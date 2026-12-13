"""Parse supported documents into the team's engine input contract.

Only extracts observable structure. It does not assert WCAG violations.
"""
from __future__ import annotations
import html
import io
import json
import re
from itertools import chain
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from .css import StyleResolver
from .pdf_tags import read_structure
from .table_logic import own_rows, table_semantics

SUPPORTED_MIME_TYPES = [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/pdf', 'text/html', 'text/plain'
]
EXTENSIONS = {'.docx': SUPPORTED_MIME_TYPES[0], '.pdf': SUPPORTED_MIME_TYPES[1],
              '.html': 'text/html', '.htm': 'text/html', '.txt': 'text/plain'}
MAX_HTML_ELEMENTS = 150_000

class ParseError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _limited_html_builder():
    """Build BeautifulSoup's tree while stopping as soon as the HTML cap is crossed."""
    from bs4.builder import HTMLParserTreeBuilder
    from bs4.builder._htmlparser import BeautifulSoupHTMLParser

    class LimitedHTMLParser(BeautifulSoupHTMLParser):
        def __init__(self, soup, *args, **kwargs):
            self.start_tag_count = 0
            super().__init__(soup, *args, **kwargs)

        def handle_starttag(self, tag, attrs, handle_empty_element=True):
            self.start_tag_count += 1
            if self.start_tag_count > MAX_HTML_ELEMENTS:
                raise ParseError('UNPROCESSABLE_FILE', 'HTML document exceeds the supported element limit.')
            super().handle_starttag(tag, attrs, handle_empty_element)

    class LimitedHTMLTreeBuilder(HTMLParserTreeBuilder):
        def feed(self, markup):
            super().feed(markup, _parser_class=LimitedHTMLParser)

    return LimitedHTMLTreeBuilder()

def _clean(s):
    return re.sub(r'\s+', ' ', s or '').strip()

def _check_html_complexity(raw: str):
    """Reject pathological DOMs before allocating a full BeautifulSoup tree.

    This deliberately counts syntactic opening tags only. It is a fast guard for
    resource limits, while BeautifulSoup remains the authoritative parser for an
    accepted document. Using ``HTMLParser`` here made an exactly-at-limit page
    take a second complete Python-level parse before its real parse.
    """
    opening_tag = re.compile(r'<[A-Za-z][A-Za-z0-9:_-]*(?=[\s/>])')
    for count, _ in enumerate(opening_tag.finditer(raw), start=1):
        if count > MAX_HTML_ELEMENTS:
            raise ParseError('UNPROCESSABLE_FILE', 'HTML document exceeds the supported element limit.')

def _add(elements, item):
    elements.append(item)

def _rgb_from_int(value):
    if value is None: return None
    return f'#{int(value) & 0xffffff:06x}'

def _docx_style_fonts(style):
    seen = set()
    while style is not None and style.style_id not in seen:
        seen.add(style.style_id)
        yield style.font
        style = style.base_style


def _style_from_runs(runs):
    from docx.enum.dml import MSO_COLOR_TYPE

    first = next((run for run in runs if (run.text or '').strip()), None)
    if first is None:
        return {}
    out = {}
    if first.bold is not None:
        out['bold'] = bool(first.bold)

    # Paragraph.runs constructs each run with its owning paragraph as the parent.
    paragraph_style = first._parent.style
    fonts = chain((first.font,), _docx_style_fonts(first.style), _docx_style_fonts(paragraph_style))
    color_found = False
    for index, font in enumerate(fonts):
        if 'font_size_pt' not in out and font.size is not None:
            out['font_size_pt'] = round(font.size.pt, 2)
        if not color_found:
            try:
                color = font.color
                color_type = color.type
                color_found = color_type is not None
                # A style's theme color needs theme and tint resolution. Keep
                # the existing direct-run behavior for cached RGB values.
                if (index == 0 or color_type == MSO_COLOR_TYPE.RGB) and color.rgb is not None:
                    out['color'] = '#' + str(color.rgb).lower()
            except (AttributeError, ValueError):
                color_found = True
        if 'font_size_pt' in out and color_found:
            break
    return out

def _docx_links(paragraph):
    from docx.oxml.ns import qn
    rels = paragraph.part.rels
    for node in paragraph._p.iterchildren():
        if node.tag == qn('w:hyperlink'):
            rid = node.get(qn('r:id'))
            href = str(rels[rid].target_ref) if rid and rid in rels else None
            text = _clean(''.join(t.text or '' for t in node.iter(qn('w:t'))))
            yield text, href

def _docx_images(paragraph):
    from docx.oxml.ns import qn
    for drawing in paragraph._p.iter(qn('w:drawing')):
        for dp in drawing.iter(qn('wp:docPr')):
            alt = dp.get('descr')
            if alt is None: alt = dp.get('title')
            yield {'type':'image','alt': alt, 'decorative': alt == '',
                   'src': dp.get('name') or None}
    # VML images also occur in legacy DOCX files; do not silently skip them.
    for im in paragraph._p.iter('{urn:schemas-microsoft-com:vml}imagedata'):
        yield {'type':'image','alt': im.get('alt'), 'decorative':False,
               'src': im.get('title') or None}

def _docx_heading_level(paragraph):
    from docx.oxml.ns import qn

    def outline_level(element):
        properties = element.find(qn('w:pPr'))
        outline = properties.find(qn('w:outlineLvl')) if properties is not None else None
        value = outline.get(qn('w:val'), '') if outline is not None else ''
        return int(value) if re.fullmatch(r'[0-9]', value) else None

    direct = outline_level(paragraph._p)
    if direct is not None:
        return direct + 1 if direct < 9 else None

    seen = set()
    style = paragraph.style
    while style is not None and style.style_id not in seen:
        seen.add(style.style_id)
        inherited = outline_level(style.element)
        if inherited is not None:
            return inherited + 1 if inherited < 9 else None
        # Preserve named built-in headings in files missing their outline metadata.
        named = re.fullmatch(r'Heading\s*([1-6])', style.name or '', re.I)
        if named:
            return int(named[1])
        style = style.base_style
    return None


def _docx_paragraph(paragraph, elements, location, standalone=True):
    text = _clean(paragraph.text)
    level = _docx_heading_level(paragraph)
    if level is not None:
        item = {'type':'heading','level':level,'text':text,'location':location}
        item.update(_style_from_runs(paragraph.runs)); _add(elements,item)
    elif text:
        item = {'type':'text','text':text,'standalone':standalone,'location':location}
        item.update(_style_from_runs(paragraph.runs)); _add(elements,item)
    for link_text, href in _docx_links(paragraph):
        _add(elements, {'type':'link','text':link_text,'href':href,'location':location})
    for img in _docx_images(paragraph):
        img['location'] = location
        _add(elements,img)

def _docx_row_repeats(row):
    from docx.oxml.ns import qn
    properties = row._tr.trPr
    marker = properties.find(qn('w:tblHeader')) if properties is not None else None
    return marker is not None and marker.get(qn('w:val'), 'true') in ('true', '1', 'on')


def _docx_table(table, elements, location):
    from docx.oxml.ns import qn
    from docx.table import Table
    from docx.text.paragraph import Paragraph
    rows = table.rows
    if not rows:
        return
    # Repeating header rows must be contiguous from the top.
    _add(elements, {'type':'table', 'rows':len(rows),
                    'has_header_row':_docx_row_repeats(rows[0]), 'has_header_column':False,
                    'layout':False, 'location':location,
                    'cells':[[cell.text for cell in row.cells] for row in rows]})
    seen_cells = set()
    for row in rows:
        for cell in row.cells:
            if cell._tc in seen_cells:
                continue
            seen_cells.add(cell._tc)
            # Cell text is not a standalone section title merely because it is bold.
            for child in cell._tc.iterchildren():
                if child.tag == qn('w:p'):
                    _docx_paragraph(Paragraph(child, cell), elements, location, standalone=False)
                elif child.tag == qn('w:tbl'):
                    _docx_table(Table(child, cell), elements, location)

def _docx(path):
    from docx import Document
    from docx.oxml.ns import qn
    from docx.table import Table
    from docx.text.paragraph import Paragraph
    doc = Document(path)
    props = doc.core_properties
    metadata = {'title': _clean(props.title), 'language':None,
                'author':_clean(props.author), 'format':'docx'}
    # Resolve the document's default language without guessing from its prose.
    # A language on Normal overrides the document-wide default; Word stores
    # that default in styles.xml/docDefaults when it is not repeated on Normal.
    style = doc.styles['Normal']
    lang = style.element.rPr.find(qn('w:lang')) if style.element.rPr is not None else None
    if lang is not None: metadata['language'] = lang.get(qn('w:val'))
    if not metadata['language']:
        defaults = doc.styles.element.find(qn('w:docDefaults'))
        run_default = defaults.find(qn('w:rPrDefault')) if defaults is not None else None
        run_props = run_default.find(qn('w:rPr')) if run_default is not None else None
        lang = run_props.find(qn('w:lang')) if run_props is not None else None
        if lang is not None: metadata['language'] = lang.get(qn('w:val'))
    elements = []
    for index, child in enumerate(doc.element.body.iterchildren(),1):
        location={'line':index}
        if child.tag == qn('w:p'):
            _docx_paragraph(Paragraph(child,doc), elements, location)
        elif child.tag == qn('w:tbl'):
            _docx_table(Table(child, doc), elements, location)
    # Extract content from DOCX headers/footers. Word stores these in separate
    # document parts, so walking doc.element.body never reaches them.
    # Use a monotonically increasing position for engine-compatible locations;
    # part and section details are additional provenance fields.
    seen_parts = set()
    position = len(list(doc.element.body.iterchildren()))
    for section_number, section in enumerate(doc.sections, 1):
        for kind in ('header', 'first_page_header', 'even_page_header',
                     'footer', 'first_page_footer', 'even_page_footer'):
            if kind.startswith('first_page_') and not section.different_first_page_header_footer:
                continue
            if kind.startswith('even_page_') and not doc.settings.odd_and_even_pages_header_footer:
                continue
            story = getattr(section, kind)
            # A later section can enable a variant inherited from an earlier section
            # where it was disabled. Deduplicate by part only after the variant is active.
            part_name = str(story.part.partname)
            if part_name in seen_parts:
                continue
            seen_parts.add(part_name)
            for child in story._element.iterchildren():
                position += 1
                location = {'line':position, 'section':section_number, 'part':kind}
                if child.tag == qn('w:p'):
                    _docx_paragraph(Paragraph(child, story), elements, location)
                elif child.tag == qn('w:tbl'):
                    _docx_table(Table(child, story), elements, location)
    return {'metadata':metadata,'elements':elements,
            'parser_info':{'format':'docx','reading_order':'document body order (approximate for floating objects)',
                           'limitations':['DOCX has no stable page numbers without rendering',
                                          'Only explicitly marked Word heading styles and header rows are authoritative',
                                          'Header/footer extraction is by section, not visual page order']}}

def _html(path):
    from bs4 import BeautifulSoup, NavigableString, Tag
    raw=Path(path).read_text(encoding='utf-8-sig')
    # Do a lightweight count before allocating BeautifulSoup nodes. On a document
    # far above the cap this exits at element 150,001 instead of constructing
    # 150,000 DOM nodes first. The limited builder remains a second guard against
    # future changes that bypass this preflight.
    _check_html_complexity(raw)
    soup=BeautifulSoup(raw, builder=_limited_html_builder())
    title = _clean(soup.title.get_text(' ',strip=True)) if soup.title else ''
    metadata={'title':title,'language':soup.html.get('lang') if soup.html else None,'format':'html'}
    # Resolve embedded and inline CSS before <style> elements are removed.
    styles=StyleResolver(soup)
    if styles.external_stylesheets: metadata['external_stylesheets']=styles.external_stylesheets
    for unwanted in soup(['script','style','noscript','template']): unwanted.decompose()
    root=soup.body or soup
    elements=[]; counter=[0]
    def loc(tag):
        counter[0]+=1
        out={'line':counter[0]}
        if tag.get('id'): out['selector']='#'+str(tag['id'])
        return out
    separate = {'a','img','table','p','li','blockquote','pre','figcaption',
                'h1','h2','h3','h4','h5','h6'}
    ids = {str(node.get('id')):node for node in soup.find_all(id=True)}
    def aria_name(node):
        # ARIA naming takes precedence over native HTML naming when nonempty.
        aria = _clean(node.get('aria-label'))
        if aria: return aria
        referenced = []
        for ident in str(node.get('aria-labelledby') or '').split():
            target = ids.get(ident)
            if target:
                text = _clean(target.get_text(' ', strip=True))
                if text: referenced.append(text)
        return ' '.join(referenced)
    def form_control_label(node):
        accessible = aria_name(node)
        if accessible: return accessible
        ident = node.get('id')
        if ident:
            label = soup.find('label', attrs={'for':str(ident)})
            if label:
                text = _clean(label.get_text(' ', strip=True))
                if text: return text
        wrapping = node.find_parent('label')
        if wrapping:
            text = _clean(wrapping.get_text(' ', strip=True))
            if text: return text
        return ''
    def text_runs(tag):
        # Resolve formatting at the text node's own parent, not at its paragraph.
        runs = []
        pending = [iter(tag.children)]
        while pending:
            child = next(pending[-1], None)
            if child is None:
                pending.pop()
            elif isinstance(child, NavigableString):
                style = styles.text_style(child.parent)
                if runs and runs[-1][1] == style:
                    runs[-1][0] += str(child)
                else:
                    runs.append([str(child), style])
            elif isinstance(child, Tag) and child.name not in separate:
                if child.name == 'br' and runs:
                    runs[-1][0] += ' '
                else:
                    pending.append(iter(child.children))
        return [(_clean(text), style) for text, style in runs if _clean(text)]
    def add_semantic_text(item, node):
        runs = text_runs(node)
        if len(runs) == 1 and runs[0][0] == item['text']:
            item.update(runs[0][1])
            _add(elements, item)
        else:
            # Keep one heading/link for structure checks. Its text runs carry
            # contrast styles separately so mixed colors are not flattened.
            _add(elements, item)
            for text, style in runs:
                _add(elements, {'type':'text', 'text':text, 'standalone':False,
                                'location':item['location'], **style})
    def walk(tag):
        pending = [iter(tag.children)]
        while pending:
            node = next(pending[-1], None)
            if node is None:
                pending.pop()
                continue
            if not isinstance(node, Tag):
                continue
            name=node.name.lower()
            if re.fullmatch(r'h[1-6]',name):
                item={'type':'heading','level':int(name[1]),'text':_clean(node.get_text(' ',strip=True)),'location':loc(node)}
                add_semantic_text(item, node)
                # Links/images inside headings still need independent checks.
                pending.append(iter(node.children))
            elif name=='img':
                # Keep the existing engine contract: effective accessible name in alt.
                # An explicit empty alt remains decorative unless ARIA supplies a name.
                alt=aria_name(node)
                if not alt: alt=node.get('alt') if node.has_attr('alt') else None
                _add(elements,{'type':'image','alt':alt,'decorative':alt=='',
                               'src':node.get('src'),'location':loc(node)})
            elif name in ('input','select','textarea'):
                input_type = str(node.get('type') or 'text').lower() if name == 'input' else name
                if name != 'input' or input_type not in ('hidden','submit','reset','button','image'):
                    label = form_control_label(node)
                    _add(elements,{'type':'form_control','control_type':input_type,
                                   'labelled':bool(label),'text':label or input_type,
                                   'location':loc(node)})
            elif name=='a':
                link_name = aria_name(node)
                if not link_name:
                    # Image-only links are named by their image's accessible name.
                    # Preserve text alongside image names in mixed-content links.
                    names = []
                    for descendant in node.descendants:
                        if isinstance(descendant, NavigableString):
                            if not descendant.find_parent(['script','style','noscript']):
                                text = _clean(str(descendant))
                                if text: names.append(text)
                        elif isinstance(descendant, Tag) and descendant.name == 'img':
                            img_name = aria_name(descendant) or _clean(descendant.get('alt'))
                            if img_name: names.append(img_name)
                    link_name = _clean(' '.join(names))
                item={'type':'link','text':link_name,
                      'href':node.get('href'),'location':loc(node)}
                add_semantic_text(item, node)
                pending.append(iter(node.children))
            elif name=='table':
                rows = own_rows(node)  # excludes rows of nested tables
                row_count, header_row, header_col = table_semantics(node, rows)
                _add(elements, {'type': 'table', 'rows': row_count,
                                'has_header_row': header_row,
                                'has_header_column': header_col,
                                'layout': str(node.get('role') or '').lower() in ('presentation', 'none'),
                               'caption':_clean(node.caption.get_text(' ',strip=True)) if node.caption else '',
                               'location':loc(node)})
                children = (child for row in rows
                            for cell in row.find_all(['td', 'th'], recursive=False)
                            for child in cell.children)
                pending.append(children)
            elif name in ('p','li','blockquote','pre','figcaption'):
                runs = text_runs(node)
                if runs:
                    location = loc(node)
                    for text, style in runs:
                        _add(elements, {'type':'text', 'text':text,
                                        'standalone':len(runs)==1,
                                        'location':location, **style})
                pending.append(iter(node.children))
            else: pending.append(iter(node.children))
    walk(root)
    return {'metadata':metadata,'elements':elements,
            'parser_info':{'format':'html','reading_order':'DOM order',
                           'limitations':['External stylesheets (<link>) are not fetched; embedded <style> and inline styles are evaluated',
                                          'Conditional @media/@supports rules, CSS variables, background images, and gradients are not evaluated; affected contrast is skipped',
                                          'JavaScript-generated document content is not executed']}}

HEADING_ROLES={f'H{i}':i for i in range(1,7)}

def _pdf_span_style(span):
    return {'font_size_pt':round(span.get('size',0),2),
            'bold':'bold' in span.get('font','').lower() or bool(span.get('flags',0) & 16),
            'color':_rgb_from_int(span.get('color'))}

def _pdf_text_lines(block, page_index, elements):
    lines=[l for l in block.get('lines',[]) if _clean(' '.join(s.get('text','') for s in l.get('spans',[])))]
    for line in lines:
        spans=line.get('spans',[])
        item={'type':'text','text':_clean(' '.join(s.get('text','') for s in spans)),
              # A line is "standalone" (could be a visual heading) only when it is its own block.
              'standalone':len(lines)==1,'location':{'page':page_index}}
        item.update(_pdf_span_style(spans[0])); _add(elements,item)

def _pdf_struct_text(blocks):
    parts=[]
    for b in blocks:
        if 'std' in b or 'raw' in b: parts.append(_pdf_struct_text(b.get('blocks',[])))
        elif b.get('type')==0:
            parts.extend(s.get('text','') for l in b.get('lines',[]) for s in l.get('spans',[]))
    return ' '.join(parts)

def _pdf_first_span(blocks):
    for b in blocks:
        if 'std' in b or 'raw' in b:
            span=_pdf_first_span(b.get('blocks',[]))
            if span: return span
        elif b.get('type')==0:
            for l in b.get('lines',[]):
                for s in l.get('spans',[]):
                    if s.get('text','').strip(): return s
    return None

def _pdf_tagged_page(blocks, page_index, elements, stats):
    """Headings and text from MuPDF's structured text, which follows the tag tree."""
    for b in blocks:
        if 'std' in b or 'raw' in b:
            stats['structure_blocks']+=1
            role=b.get('std') or b.get('raw')
            children=b.get('blocks',[])
            if role in HEADING_ROLES:
                item={'type':'heading','level':HEADING_ROLES[role],'text':_clean(_pdf_struct_text(children)),
                      'location':{'page':page_index}}
                span=_pdf_first_span(children)
                if span: item.update(_pdf_span_style(span))
                _add(elements,item)
            elif role in ('Figure','Artifact'):
                continue  # Figures come from the tag tree with their alt text; text inside a chart is part of it.
            else:
                _pdf_tagged_page(children, page_index, elements, stats)
        elif b.get('type')==0:
            _pdf_text_lines(b, page_index, elements)

def _pdf_tagged_fallback(doc, page, page_index, structure, elements, stats):
    """Keep tagged text when MuPDF cannot expose its collected structure blocks.

    Some tagged PDFs have a valid ParentTree but PyMuPDF's structure collector returns
    no blocks. In that case, align text-bearing marked-content sequences in the page
    stream with MuPDF's ordinary text blocks, then use the PDF structure tree's roles.
    We only claim headings when every extracted text block maps unambiguously.
    """
    import re
    plain = page.get_text('dict', sort=False)['blocks']
    text_blocks = [b for b in plain if b.get('type') == 0]
    mcids = []
    pattern = re.compile(rb'/[^\s/<>()\[\]]+\s*<<\s*/MCID\s+(\d+)[^>]*>>\s*BDC(.*?)EMC', re.S)
    for stream_xref in page.get_contents():
        content = doc.xref_stream(stream_xref) or b''
        for match in pattern.finditer(content):
            if re.search(rb'\bBT\b', match.group(2)):
                mcids.append(int(match.group(1)))
    if len(mcids) != len(text_blocks):
        # Plain text remains useful, but don't assign tag semantics by guesswork.
        for block in plain:
            if block.get('type') == 0:
                _pdf_text_lines(block, page_index, elements)
        return False
    roles = structure.get('marked_content', {})
    for block, mcid in zip(text_blocks, mcids):
        role = roles.get((page_index, mcid))
        if role in HEADING_ROLES:
            text = _clean(' '.join(span.get('text', '') for line in block.get('lines', [])
                                    for span in line.get('spans', [])))
            if text:
                item = {'type':'heading', 'level':HEADING_ROLES[role], 'text':text,
                        'location':{'page':page_index}}
                first = next((span for line in block.get('lines', []) for span in line.get('spans', [])
                              if span.get('text', '').strip()), None)
                if first:
                    item.update(_pdf_span_style(first))
                _add(elements, item)
        else:
            _pdf_text_lines(block, page_index, elements)
    stats['structure_blocks'] += len(mcids)
    return True

def _pdf(path):
    import pymupdf as fitz
    doc=fitz.open(path)
    if doc.needs_pass: raise ParseError('UNPROCESSABLE_FILE','Password-protected PDFs are not supported.')
    structure=read_structure(doc)
    tagged=bool(structure and structure['elements'])
    metadata={'title':_clean(doc.metadata.get('title')),'language':None,'format':'pdf','tagged':tagged}
    try:
        lang=doc.pdf_catalog() and doc.xref_get_key(doc.pdf_catalog(),'Lang')
        if lang and lang[0]=='string': metadata['language']=lang[1].strip('()')
    except Exception: pass
    elements=[]; stats={'structure_blocks':0}
    for page_index,page in enumerate(doc,1):
        if tagged:
            blocks=page.get_text('dict',flags=fitz.TEXTFLAGS_DICT|fitz.TEXT_COLLECT_STRUCTURE)['blocks']
            if blocks:
                _pdf_tagged_page(blocks, page_index, elements, stats)
            else:
                _pdf_tagged_fallback(doc, page, page_index, structure, elements, stats)
            for number,figure in enumerate(structure['figures'],1):
                if figure['page']==page_index:
                    _add(elements,{'type':'image','alt':figure['alt'],'decorative':False,'src':f'Figure {number}',
                                   'location':{'page':page_index}})
            for table in structure['tables']:
                rows=table['rows']
                if table['page']==page_index:
                    _add(elements,{'type':'table','rows':len(rows),
                                   'has_header_row':bool(rows) and 'TH' in rows[0],
                                   'has_header_column':bool(rows) and all(r and r[0]=='TH' for r in rows),
                                   'layout':False,'location':{'page':page_index}})
        else:
            for block in page.get_text('dict',sort=True)['blocks']:
                if block['type']==1:
                    # An untagged PDF cannot carry alt text; the engine reports the missing tags instead.
                    _add(elements,{'type':'image','alt':None,'decorative':False,
                                   'src':f"page-{page_index}-image-{block.get('number',0)}",'location':{'page':page_index}})
                elif block['type']==0:
                    _pdf_text_lines(block, page_index, elements)
        # PDF link target rectangles may not cleanly correspond to extracted words.
        for link in page.get_links():
            if not link.get('uri'): continue
            rect=link.get('from')
            label=_clean(page.get_textbox(rect)) if rect is not None else ''
            _add(elements,{'type':'link','text':label,'href':link['uri'],'location':{'page':page_index}})
    if tagged:
        for item in structure['figures']+structure['tables']:
            if item['page'] is None:  # no page reference anywhere in the element's subtree
                rows=item.get('rows')
                _add(elements,{'type':'image','alt':item['alt'],'decorative':False,'src':None} if rows is None else
                     {'type':'table','rows':len(rows),'has_header_row':bool(rows) and 'TH' in rows[0],
                      'has_header_column':bool(rows) and all(r and r[0]=='TH' for r in rows),'layout':False})
        # Without a ParentTree MuPDF cannot map page content to tags, so heading text is unknown.
        if not stats['structure_blocks'] and structure['headings']:
            metadata['not_extracted']=['headings']
    else:
        # Untagged: headings, tables and alt text do not exist for assistive technology.
        # The engine reports the missing tags once instead of guessing structure from fonts.
        metadata['not_extracted']=['alt_text','headings','tables']
    doc.close()
    limitations=['Background colors and OCR of scanned pages are not supported',
                 'PDF links are appended per page after extracted page content']
    if tagged:
        limitations+=['Structure roles other than headings, figures, and tables are not evaluated',
                      'Reading order of tags versus visual order is not compared']
    else:
        limitations+=['The PDF is untagged, so heading, table, and image semantics are absent']
    return {'metadata':metadata,'elements':elements,
            'parser_info':{'format':'pdf','tagged':tagged,
                           'reading_order':'tag tree order' if tagged else 'page order and spatial text sorting (approximate)',
                           'limitations':limitations}}

def _txt(path):
    raw=Path(path).read_text(encoding='utf-8-sig')
    elements=[{'type':'text','text':line.strip(),'standalone':True,'location':{'line':i}}
              for i,line in enumerate(raw.splitlines(),1) if line.strip()]
    # Plain text cannot carry a title, language, headings, images or tables, so none can be missing.
    return {'metadata':{'title':'','language':None,'format':'txt',
                        'not_extracted':['title','language','headings','alt_text','tables']},'elements':elements,
            'parser_info':{'format':'txt','reading_order':'line order',
                           'limitations':['Plain text has no semantic headings, alt text, styling, tables, or metadata']}}

def parse_document(path: str | Path) -> dict[str,Any]:
    """Return engine-ready JSON object; raises ParseError on unsupported/corrupt input.

    The API server should enforce its own upload size and content validation.
    """
    p=Path(path)
    if not p.is_file(): raise ParseError('UNPROCESSABLE_FILE','Document was not found.')
    if p.stat().st_size==0: raise ParseError('UNPROCESSABLE_FILE','Document is empty.')
    extension=p.suffix.lower()
    if extension not in EXTENSIONS: raise ParseError('UNSUPPORTED_FILE_TYPE','Unsupported document type.')
    try:
        if extension=='.docx': result=_docx(p)
        elif extension=='.pdf': result=_pdf(p)
        elif extension in ('.html','.htm'): result=_html(p)
        else: result=_txt(p)
    except ParseError: raise
    except Exception as exc:
        raise ParseError('UNPROCESSABLE_FILE',f'Document could not be parsed: {type(exc).__name__}') from exc
    if not isinstance(result.get('elements'),list): raise ParseError('UNPROCESSABLE_FILE','Invalid parser result.')
    return result
