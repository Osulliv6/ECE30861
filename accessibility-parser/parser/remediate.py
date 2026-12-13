"""Automatically repair the accessibility problems that have a safe, mechanical fix.

remediate(src, dst) writes a repaired copy of src to dst and returns the list of
changes, plus the parsed structure of both files so the caller (the Node engine)
can report which findings remain. It never invents content that needs human
judgment: missing alt text, vague link text, and untagged PDFs are left for a
person, and appear in the remaining findings.

Repairs, by format:

| Repair                              | WCAG  | HTML | DOCX | PDF |
| ----------------------------------- | ----- | ---- | ---- | --- |
| Set the document language           | 3.1.1 | yes  | yes  | yes |
| Set the document title              | 2.4.2 | yes  | yes  | yes |
| Remove empty headings               | 2.4.6 | yes  | yes  | no  |
| Close gaps in heading levels        | 1.3.1 | yes  | yes  | no  |
| Mark the first table row as header  | 1.3.1 | yes  | yes  | no  |
| Adjust low-contrast text colors     | 1.4.3 | yes  | yes  | no  |
| Remove "image of" from alt text     | 1.1.1 | yes  | yes  | no  |

Only problems that exist are changed; an existing valid title or language is kept.
"""
from __future__ import annotations

import re
import shutil
from pathlib import Path
from typing import Any

from .css import StyleResolver, contrast_ratio, fix_contrast, parse_color, required_ratio, to_hex
from .document_parser import EXTENSIONS, ParseError, _docx_row_repeats, parse_document
from .table_logic import own_rows, table_semantics

LANGUAGE_RE = re.compile(r'^[a-z]{2,3}(-[a-z0-9]{2,8})*$', re.I)
# Matches the engine's REDUNDANT_ALT check (engine/checks.mjs) plus the space after it.
REDUNDANT_ALT_RE = re.compile(r'^(an? )?(image|picture|photo|graphic) of\b\s*', re.I)
WHITE = (255, 255, 255, 1.0)


def _clean(s: str | None) -> str:
    return re.sub(r'\s+', ' ', s or '').strip()


def _snippet(text: str) -> dict | None:
    text = _clean(text)
    return {'snippet': text if len(text) <= 80 else text[:79] + '…'} if text else None


def valid_language(value: Any) -> bool:
    return isinstance(value, str) and bool(LANGUAGE_RE.fullmatch(value.strip()))


def relevel(levels: list[int]) -> list[int]:
    """Close gaps in a heading outline while keeping its shape: each heading becomes one
    level below its nearest preceding heading with a smaller original level (level 1 when
    there is none), so siblings stay siblings and only skipped levels are removed."""
    out, stack = [], []  # stack of (original level, new level) for the open sections
    for level in levels:
        while stack and stack[-1][0] >= level:
            stack.pop()
        new = stack[-1][1] + 1 if stack else 1
        stack.append((level, new))
        out.append(new)
    return out


def trim_redundant_alt(alt: str | None) -> str | None:
    """Return alt text without a leading "image of" phrase, or None when there is nothing
    to trim or nothing would be left (an empty result would wrongly mark it decorative)."""
    text = (alt or '').strip()
    match = REDUNDANT_ALT_RE.match(text)
    if not match:
        return None
    rest = text[match.end():].strip()
    return rest[0].upper() + rest[1:] if rest else None


class Plan:
    """Collects the repairs shared by every format."""

    def __init__(self, parsed, language, title, wcag_level, selected):
        meta = parsed.get('metadata') or {}
        unavailable = set(meta.get('not_extracted') or [])
        self.changes = []
        self.selected = selected
        self.counts = {}
        self.aa = wcag_level == 'AA'
        self.language = (language or '').strip() if 'language' not in unavailable and not valid_language(meta.get('language')) else ''
        self.title = _clean(title) if 'title' not in unavailable and not _clean(meta.get('title')) else ''
        self.old_language = meta.get('language') or None

    def offer(self, kind, criterion, description, before, after, text='', needs_review=True):
        number = self.counts.get(kind, 0) + 1
        self.counts[kind] = number
        change_id = f'{kind}-{number}'
        if self.selected is not None and change_id not in self.selected:
            return False
        self.changes.append({
            'id': change_id, 'wcag_criterion': criterion, 'description': description,
            'before': before, 'after': after, 'location': _snippet(text),
            'needs_review': needs_review,
        })
        return True

    def set_language(self):
        return self.language and self.offer('language', '3.1.1', 'Set the document language.',
                                            self.old_language, self.language, needs_review=False)

    def set_title(self):
        return self.title and self.offer('title', '2.4.2', 'Set the document title.',
                                         None, self.title, needs_review=False)


# ---- HTML ----------------------------------------------------------------------------------

HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']
TEXT_TAGS = HEADING_TAGS + ['p', 'li', 'blockquote', 'pre', 'figcaption', 'a']


def _set_inline_color(tag, color: str, important: bool):
    style = tag.get('style', '')
    declaration = f'color: {color}{" !important" if important else ""}'
    tag['style'] = f'{style}; {declaration}' if style else declaration


def _html_contrast_targets(soup):
    from bs4 import Comment

    excluded = ['script', 'style', 'template', 'noscript', 'head']
    boundaries = TEXT_TAGS + excluded + ['table']
    groups = {}
    for node in soup.find_all(string=True):
        if isinstance(node, Comment) or not node.strip():
            continue
        block = node.find_parent(boundaries)
        if block is None or block.name not in TEXT_TAGS or block.find_parent(excluded):
            continue
        tag = node.parent
        _, parts = groups.setdefault(id(tag), (tag, []))
        parts.append(str(node))
    return ((tag, _clean(' '.join(parts))) for tag, parts in groups.values())


def _remediate_html(src: Path, dst: Path, plan: Plan):
    from bs4 import BeautifulSoup
    raw = src.read_text(encoding='utf-8-sig')
    soup = BeautifulSoup(raw, 'html.parser')
    styles = StyleResolver(soup) if plan.aa else None

    # Contrast fixes are computed against the original styles, then applied.
    contrast = []
    for tag, text in _html_contrast_targets(soup) if styles is not None else ():
        style = styles.text_style(tag)
        if 'color' not in style:
            continue
        background_color = styles.declared(tag, 'background-color')
        if background_color and background_color[0].lower() == 'currentcolor':
            continue  # Changing the foreground also changes this background.
        fg, bg = parse_color(style['color']), parse_color(style.get('background') or '#ffffff')
        required = required_ratio(style.get('font_size_pt'), style.get('bold'))
        if fg and bg and contrast_ratio(fg, bg) < required:
            fixed = fix_contrast(fg, bg, required)
            if fixed:
                own = styles.declared(tag, 'color')
                contrast.append((tag, to_hex(fixed), bool(own and own[1]), style['color'], text,
                                 contrast_ratio(fixed, bg), required))
    for tag, color, important, old, text, ratio, required in contrast:
        if plan.offer('contrast', '1.4.3', f'Adjust text contrast to {ratio:.2f}:1 (required {required:g}:1).',
                      old, color, text):
            _set_inline_color(tag, color, important)

    if soup.html is not None and plan.set_language():
        soup.html['lang'] = plan.language
    if soup.html is not None and plan.set_title():
        head = soup.head
        if head is None:
            head = soup.new_tag('head')
            soup.html.insert(0, head)
        title_tag = soup.title or soup.new_tag('title')
        title_tag.string = plan.title
        if title_tag.parent is None:
            head.append(title_tag)

    headings = []
    for heading in soup.find_all(HEADING_TAGS):
        if not heading.get_text(strip=True) and not heading.find(['img', 'svg', 'object', 'input']):
            if plan.aa and plan.offer('empty-heading', '2.4.6', 'Remove an empty heading.',
                                      f'<{heading.name}>', None, needs_review=False):
                heading.decompose()
        else:
            headings.append(heading)

    for heading, new in zip(headings, relevel([int(h.name[1]) for h in headings])):
        old = int(heading.name[1])
        if new != old and plan.offer('heading', '1.3.1', 'Close a gap in the heading outline.',
                                     f'<h{old}>', f'<h{new}>', heading.get_text(' ', strip=True)):
            heading.name = f'h{new}'

    for table in soup.find_all('table'):
        if (table.get('role') or '').lower() in ('presentation', 'none'):
            continue
        rows = own_rows(table)
        if len(rows) < 2 or rows[0].find('th', recursive=False):
            continue
        _, header_row, header_column = table_semantics(table, rows)
        if header_row or header_column:
            continue
        cells = rows[0].find_all('td', recursive=False)
        caption = table.caption.get_text(' ', strip=True) if table.caption else ' '.join(
            c.get_text(' ', strip=True) for c in cells)
        if cells and plan.offer('table', '1.3.1', 'Mark the first row as column headers. Confirm the row contains headings.',
                                '<td>', '<th scope="col">', caption):
            for cell in cells:
                cell.name = 'th'
                cell['scope'] = 'col'

    for image in soup.find_all('img'):
        # An aria-label or aria-labelledby name overrides alt, so editing alt would not help.
        if image.get('aria-label') or image.get('aria-labelledby') or not image.has_attr('alt'):
            continue
        trimmed = trim_redundant_alt(image['alt'])
        if trimmed and plan.offer('alt-text', '1.1.1', 'Remove a redundant “image of” phrase from alternative text.',
                                  image['alt'], trimmed, image['alt']):
            image['alt'] = trimmed

    dst.write_text(str(soup), encoding='utf-8')


# ---- DOCX ----------------------------------------------------------------------------------

def _remediate_docx(src: Path, dst: Path, plan: Plan):
    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import RGBColor
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = Document(src)

    if plan.set_language():
        rpr = doc.styles['Normal'].element.get_or_add_rPr()
        lang = rpr.find(qn('w:lang'))
        if lang is None:
            lang = OxmlElement('w:lang')
            rpr.append(lang)
        lang.set(qn('w:val'), plan.language)
        doc.core_properties.language = plan.language
    if plan.set_title():
        doc.core_properties.title = plan.title

    body = [Paragraph(c, doc) if c.tag == qn('w:p') else Table(c, doc)
            for c in doc.element.body.iterchildren() if c.tag in (qn('w:p'), qn('w:tbl'))]
    paragraphs = [b for b in body if isinstance(b, Paragraph)]

    def heading_level(p):
        m = re.match(r'^Heading\s*([1-6])$', p.style.name if p.style is not None else '', re.I)
        return int(m.group(1)) if m else None

    headings = []
    for p in paragraphs:
        level = heading_level(p)
        if not level:
            continue
        if not _clean(p.text) and not p._p.findall('.//' + qn('w:drawing')):
            if plan.aa and plan.offer('empty-heading', '2.4.6', 'Remove the heading style from an empty paragraph.',
                                      f'Heading {level}', 'Normal', needs_review=False):
                p.style = doc.styles['Normal']
        else:
            headings.append(p)

    for p, new in zip(headings, relevel([heading_level(p) for p in headings])):
        old = heading_level(p)
        if new == old:
            continue
        try:
            new_style = doc.styles[f'Heading {new}']
        except KeyError:
            continue
        if plan.offer('heading', '1.3.1', 'Close a gap in the heading outline.',
                      f'Heading {old}', f'Heading {new}', p.text):
            p.style = new_style

    for table in (b for b in body if isinstance(b, Table)):
        rows = table.rows
        if len(rows) < 2 or _docx_row_repeats(rows[0]):
            continue
        # Promoting the first row would also activate any contiguous marked rows below it.
        if _docx_row_repeats(rows[1]):
            continue
        if not plan.offer('table', '1.3.1', 'Mark the first row as a repeating header. Confirm the row contains headings.',
                          'Ordinary row', 'Repeating header row', ' '.join(c.text for c in rows[0].cells)):
            continue
        properties = rows[0]._tr.get_or_add_trPr()
        marker = properties.find(qn('w:tblHeader'))
        if marker is None:
            properties.append(OxmlElement('w:tblHeader'))
        else:
            marker.attrib.pop(qn('w:val'), None)

    # The parser reads an image's description, falling back to its title.
    for properties in doc.element.body.iter(qn('wp:docPr')):
        key = 'descr' if properties.get('descr') is not None else 'title'
        trimmed = trim_redundant_alt(properties.get(key))
        if trimmed and plan.offer('alt-text', '1.1.1', 'Remove a redundant “image of” phrase from alternative text.',
                                  properties.get(key), trimmed, properties.get(key)):
            properties.set(key, trimmed)

    # The parser and engine assume a white page; paragraph shading is not evaluated.
    for p in paragraphs if plan.aa else ():
        for run in p.runs:
            if not (run.text or '').strip():
                continue
            try:
                rgb = run.font.color.rgb if run.font.color is not None else None
            except (AttributeError, ValueError):
                rgb = None
            if rgb is None:
                continue
            fg = parse_color('#' + str(rgb))
            size = run.font.size.pt if run.font.size is not None else None
            required = required_ratio(size, bool(run.bold))
            if not fg or contrast_ratio(fg, WHITE) >= required:
                continue
            fixed = fix_contrast(fg, WHITE, required)
            if not fixed:
                continue
            if plan.offer('contrast', '1.4.3', f'Adjust text contrast to {contrast_ratio(fixed, WHITE):.2f}:1 (required {required:g}:1).',
                          '#' + str(rgb).lower(), to_hex(fixed), run.text):
                run.font.color.rgb = RGBColor.from_string(to_hex(fixed)[1:].upper())
    doc.save(dst)


# ---- PDF -----------------------------------------------------------------------------------

PDF_INFO_KEYS = ('author', 'producer', 'creator', 'title', 'subject', 'keywords', 'creationDate', 'modDate', 'trapped')


def _remediate_pdf(src: Path, dst: Path, plan: Plan):
    import pymupdf as fitz
    doc = fitz.open(src)
    if doc.needs_pass:
        raise ParseError('UNPROCESSABLE_FILE', 'Password-protected PDFs are not supported.')
    catalog = doc.pdf_catalog()
    if plan.set_language():
        doc.xref_set_key(catalog, 'Lang', fitz.get_pdf_str(plan.language))
    if plan.set_title():
        info = {k: v for k, v in (doc.metadata or {}).items() if k in PDF_INFO_KEYS and v}
        info['title'] = plan.title
        doc.set_metadata(info)
        # PDF technique PDF18: viewers show the title instead of the file name.
        doc.xref_set_key(catalog, 'ViewerPreferences/DisplayDocTitle', 'true')
    doc.save(dst, garbage=1)
    doc.close()


# ---- Entry point ---------------------------------------------------------------------------

def remediate(src: str | Path, dst: str | Path, *, language: str | None = None,
              title: str | None = None, wcag_level='AA', selected=None) -> dict[str, Any]:
    """Write a repaired copy of src to dst. Returns {changes, before, after}, where before and
    after are parser output for the engine. Raises ParseError like parse_document."""
    src, dst = Path(src), Path(dst)
    if language is not None and not valid_language(language):
        raise ParseError('INVALID_LANGUAGE', 'language must be a BCP 47 tag such as "en" or "en-US".')
    before = parse_document(src)
    extension = src.suffix.lower()
    if extension not in EXTENSIONS or dst.suffix.lower() != extension:
        raise ParseError('UNSUPPORTED_FILE_TYPE', 'Unsupported document type.')
    plan = Plan(before, language, title, wcag_level, selected)
    try:
        if extension in ('.html', '.htm'):
            _remediate_html(src, dst, plan)
        elif extension == '.docx':
            _remediate_docx(src, dst, plan)
        elif extension == '.pdf':
            _remediate_pdf(src, dst, plan)
        else:
            shutil.copyfile(src, dst)  # Plain text has nothing that can be repaired.
    except ParseError:
        raise
    except Exception as exc:
        raise ParseError('UNPROCESSABLE_FILE', f'Document could not be repaired: {type(exc).__name__}') from exc
    if selected is not None and selected != {change['id'] for change in plan.changes}:
        raise ParseError('INVALID_SELECTION', 'Selected edits no longer match the document. Preview repairs again.')
    if not plan.changes:
        shutil.copyfile(src, dst)
    after = parse_document(dst) if plan.changes else before
    return {'changes': plan.changes, 'before': before, 'after': after}
