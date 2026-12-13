from pathlib import Path
import pytest
from docx import Document
from parser import parse_document, ParseError
from parser import document_parser


def test_html_element_limit_accepts_150000_and_rejects_150001():
    at_limit = '<i></i>' * document_parser.MAX_HTML_ELEMENTS
    document_parser._check_html_complexity(at_limit)
    with pytest.raises(ParseError, match='element limit'):
        document_parser._check_html_complexity(at_limit + '<i></i>')


def test_docx_structure(tmp_path):
    p=tmp_path/'syllabus.docx'; d=Document(); d.core_properties.title='Syllabus'
    d.add_heading('Course syllabus',level=1)
    d.add_paragraph('Course requirements')
    t=d.add_table(rows=2,cols=2); t.cell(0,0).text='Item'; t.cell(0,1).text='Points'
    t.cell(1,0).text='Quiz'; t.cell(1,1).text='10'
    d.save(p)
    parsed=parse_document(p)
    assert parsed['metadata']['title']=='Syllabus'
    assert parsed['elements'][0]['type']=='heading'
    assert parsed['elements'][0]['level']==1
    assert any(e['type']=='table' and e['rows']==2 for e in parsed['elements'])

def test_html_structure(tmp_path):
    p=tmp_path/'test.html'
    p.write_text('''<!doctype html><html lang="en"><head><title>Test</title></head><body>
<h1>Hello</h1><p style="color: #999999; font-size: 12pt">Intro <a href="https://example.org">click here</a></p>
<img src="x.png"><img src="dec.png" alt=""><table><tr><th>Title</th><th>Points</th></tr><tr><td>Quiz</td><td>10</td></tr></table>
</body></html>''')
    data=parse_document(p)
    assert data['metadata']['language']=='en'
    assert data['metadata']['title']=='Test'
    assert [e['type'] for e in data['elements']].count('image')==2
    assert [e['alt'] for e in data['elements'] if e['type']=='image']==[None,'']
    assert any(e['type']=='table' and e['has_header_row'] for e in data['elements'])
    assert any(e['type']=='link' and e['text']=='click here' for e in data['elements'])
    assert any(e['type']=='text' and e.get('color')=='#999999' for e in data['elements'])

def test_html_inherits_inline_text_color_and_respects_nearest_override(tmp_path):
    p = tmp_path/'inherited.html'
    p.write_text('''<!doctype html><html lang="en"><head><title>Test</title></head>
    <body style="color: #aaaaaa"><p>Inherited color</p>
    <div style="color: #111111"><p>Nearest ancestor</p>
    <p style="color: #222222">Local override</p></div></body></html>''')
    elements = parse_document(p)['elements']
    colors = {e['text']: e.get('color') for e in elements if e['type'] == 'text'}
    assert colors == {'Inherited color': '#aaaaaa', 'Nearest ancestor': '#111111', 'Local override': '#222222'}

def test_pdf(tmp_path):
    import pymupdf as fitz
    path=tmp_path/'page.pdf'; doc=fitz.open(); page=doc.new_page()
    page.insert_text((70,70),'Welcome to the course', fontsize=12)
    doc.set_metadata({'title':'Course'}); doc.save(path); doc.close()
    parsed=parse_document(path)
    assert parsed['metadata']['title']=='Course'
    assert any(e['type']=='text' and 'Welcome' in e['text'] for e in parsed['elements'])
    assert all(e['location']['page']==1 for e in parsed['elements'])

def test_txt_and_bad_file(tmp_path):
    p=tmp_path/'notes.txt'; p.write_text('Hello\n\nWorld\n')
    assert len(parse_document(p)['elements'])==2
    empty=tmp_path/'empty.txt';empty.touch()
    with pytest.raises(ParseError) as error:parse_document(empty)
    assert error.value.code=='UNPROCESSABLE_FILE'
    bad=tmp_path/'test.exe';bad.write_text('x')
    with pytest.raises(ParseError) as error:parse_document(bad)
    assert error.value.code=='UNSUPPORTED_FILE_TYPE'

FIXTURES=Path(__file__).resolve().parents[2]/'tests'/'fixtures'/'documents'

def test_docx_images_links_language_and_header_rows(tmp_path):
    parsed=parse_document(FIXTURES/'course.docx')
    assert parsed['metadata']['language']=='en-US'
    images=[e for e in parsed['elements'] if e['type']=='image']
    assert [i['alt'] for i in images]==[None,'Bar chart of the grade distribution']
    assert {'type':'link','text':'click here','href':'https://example.edu/rubric','location':{'line':7}} in parsed['elements']
    table=next(e for e in parsed['elements'] if e['type']=='table')
    assert table['has_header_row'] is False
    # Word's "Repeat as header row" marks a real header.
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    d=Document(); t=d.add_table(rows=2,cols=1)
    tr_pr=t.rows[0]._tr.get_or_add_trPr(); tr_pr.append(OxmlElement('w:tblHeader'))
    p=tmp_path/'header.docx'; d.save(p)
    assert next(e for e in parse_document(p)['elements'] if e['type']=='table')['has_header_row'] is True

def test_docx_uses_document_default_language_when_normal_style_has_none(tmp_path):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    d = Document()
    d.core_properties.language = 'fr-FR'
    defaults = d.styles.element.find(qn('w:docDefaults'))
    if defaults is None:
        defaults = OxmlElement('w:docDefaults'); d.styles.element.insert(0, defaults)
    run_default = defaults.find(qn('w:rPrDefault'))
    if run_default is None:
        run_default = OxmlElement('w:rPrDefault'); defaults.append(run_default)
    run_props = run_default.find(qn('w:rPr'))
    if run_props is None:
        run_props = OxmlElement('w:rPr'); run_default.append(run_props)
    lang = OxmlElement('w:lang'); lang.set(qn('w:val'), 'en-US'); run_props.append(lang)
    normal = d.styles['Normal'].element
    if normal.rPr is not None:
        normal_lang = normal.rPr.find(qn('w:lang'))
        if normal_lang is not None: normal.rPr.remove(normal_lang)
    p = tmp_path / 'default-language.docx'; d.save(p)
    assert parse_document(p)['metadata']['language'] == 'en-US'

def test_html_extracts_native_and_aria_form_labels(tmp_path):
    p = tmp_path / 'form-labels.html'
    p.write_text('''<!doctype html><html lang="en"><head><title>Form</title></head><body>
    <label for="email">Email</label><input id="email" type="email">
    <label>Search <input type="search"></label>
    <span id="msg">Message</span><textarea aria-labelledby="msg"></textarea>
    <input type="text" placeholder="Name"><input type="hidden" name="token">
    </body></html>''')
    controls = [e for e in parse_document(p)['elements'] if e['type'] == 'form_control']
    assert [(e['control_type'], e['labelled']) for e in controls] == [
        ('email', True), ('search', True), ('textarea', True), ('text', False)]

def test_unextractable_semantics_are_declared_for_the_engine():
    pdf=parse_document(FIXTURES/'course.pdf')
    assert pdf['metadata']['tagged'] is False
    assert pdf['metadata']['not_extracted']==['alt_text','headings','tables']
    assert pdf['metadata']['language']=='en-US'
    txt=parse_document(FIXTURES/'notes.txt')
    assert set(txt['metadata']['not_extracted'])>={'title','language','headings'}
    assert 'not_extracted' not in parse_document(FIXTURES/'course.docx')['metadata']

def test_corrupt_and_encrypted_documents_raise_parse_errors():
    for name in ['corrupt.docx','encrypted.pdf']:
        with pytest.raises(ParseError) as error: parse_document(FIXTURES/name)
        assert error.value.code=='UNPROCESSABLE_FILE'

def test_cli_stdout_is_only_json():
    import json, subprocess, sys
    root=Path(__file__).resolve().parents[1]
    for name in ['course.pdf','corrupt.docx']:
        out=subprocess.run([sys.executable,'-m','parser.cli',str(FIXTURES/name)],cwd=root,capture_output=True,text=True).stdout
        json.loads(out)  # A library warning on stdout would make this fail.


# ---- Tagged PDF ------------------------------------------------------------------------------

def test_tagged_pdf_headings_figures_and_tables_come_from_the_tags():
    parsed=parse_document(FIXTURES/'tagged.pdf')
    meta=parsed['metadata']
    assert meta['tagged'] is True and 'not_extracted' not in meta
    headings=[(e['level'],e['text'],e['location']['page']) for e in parsed['elements'] if e['type']=='heading']
    assert headings==[(1,'Course Syllabus',1),(3,'Grading',1)]  # H1 via the /RoleMap entry Title1 -> H1
    images=[(e['alt'],e['location']['page']) for e in parsed['elements'] if e['type']=='image']
    assert images==[(None,1),('Bar chart of the grade distribution',2)]
    tables=[(e['rows'],e['has_header_row'],e['location']['page']) for e in parsed['elements'] if e['type']=='table']
    assert tables==[(2,True,1),(2,False,2)]  # header row inside THead; second table has only TD cells
    # Heading text is not also reported as body text (no duplicate "fake heading" candidates).
    assert not any(e['type']=='text' and e['text'] in ('Course Syllabus','Grading') for e in parsed['elements'])


def test_tagged_pdf_without_parent_tree_does_not_claim_headings_are_missing(tmp_path):
    import pymupdf as fitz
    doc=fitz.open(FIXTURES/'tagged.pdf')
    root=int(doc.xref_get_key(doc.pdf_catalog(),'StructTreeRoot')[1].split()[0])
    doc.xref_set_key(root,'ParentTree','null')
    path=tmp_path/'no-parent-tree.pdf'; doc.save(path); doc.close()
    parsed=parse_document(path)
    assert parsed['metadata']['tagged'] is True
    assert parsed['metadata']['not_extracted']==['headings']
    # Figures and tables come from the tag tree itself, so they are still read.
    assert [e['alt'] for e in parsed['elements'] if e['type']=='image']==[None,'Bar chart of the grade distribution']


def test_figure_actual_text_counts_as_a_text_alternative(tmp_path):
    import pymupdf as fitz
    doc=fitz.open(FIXTURES/'tagged.pdf')
    figure=next(x for x in range(1,doc.xref_length()) if doc.xref_get_key(x,'S')==('name','/Figure') and doc.xref_get_key(x,'Alt')[0]=='null')
    doc.xref_set_key(figure,'ActualText',fitz.get_pdf_str('Photo of the lab bench'))
    path=tmp_path/'actual-text.pdf'; doc.save(path); doc.close()
    assert [e['alt'] for e in parse_document(path)['elements'] if e['type']=='image'][0]=='Photo of the lab bench'


def test_structure_tree_cycles_do_not_hang(tmp_path):
    import pymupdf as fitz
    doc=fitz.open(FIXTURES/'tagged.pdf')
    root=int(doc.xref_get_key(doc.pdf_catalog(),'StructTreeRoot')[1].split()[0])
    top=int(doc.xref_get_key(root,'K')[1].strip('[]').split()[0])
    doc.xref_set_key(top,'K',f'[{top} 0 R]')  # the Document element contains itself
    path=tmp_path/'cycle.pdf'; doc.save(path); doc.close()
    assert parse_document(path)['metadata']['tagged'] is True


# ---- DOCX headers and footers ----------------------------------------------------------------

def test_docx_header_footer_content(tmp_path):
    doc = Document()
    doc.add_paragraph('Body text')
    section = doc.sections[0]
    section.header.paragraphs[0].text = 'Header text'
    section.footer.paragraphs[0].text = 'Footer text'
    path = tmp_path / 'header-footer.docx'
    doc.save(path)
    parsed = parse_document(path)
    texts = [e for e in parsed['elements'] if e['type'] == 'text']
    assert any(e['text'] == 'Body text' for e in texts)
    assert any(e['text'] == 'Header text' and e['location']['part'] == 'header' for e in texts)
    assert any(e['text'] == 'Footer text' and e['location']['part'] == 'footer' for e in texts)
    assert len([e for e in texts if e['text'] == 'Header text']) == 1

def test_docx_header_footer_across_sections_no_duplicates(tmp_path):
    from docx.enum.section import WD_SECTION_START
    doc = Document()
    doc.sections[0].header.paragraphs[0].text = 'Shared header'
    doc.add_section(WD_SECTION_START.NEW_PAGE)
    path = tmp_path / 'linked-sections.docx'
    doc.save(path)
    parsed = parse_document(path)
    assert sum(e.get('text') == 'Shared header' for e in parsed['elements']) == 1


@pytest.mark.parametrize("wrapper", ["div", "span"])
def test_html_handles_nesting_deeper_than_python_recursion_limit(tmp_path, wrapper):
    depth = 1200
    nested = f'<{wrapper}>' * depth + 'Deep text' + f'</{wrapper}>' * depth
    body = f'<p>{nested}</p>' if wrapper == 'span' else nested.replace('Deep text', '<p>Deep text</p>')
    path = tmp_path / 'nested.html'
    path.write_text(f'<body style="color: navy; background: white; font-size: 20px; font-weight: bold">'
                    f'{body}<p>Next paragraph</p></body>', encoding='utf-8')
    items = parse_document(path)['elements']
    assert [item['text'] for item in items] == ['Deep text', 'Next paragraph']
    assert [item['location']['line'] for item in items] == [1, 1]
    for item in items:
        assert item['color'] == '#000080'
        assert item['background'] == '#ffffff'
        assert item['font_size_pt'] == 15
        assert item['bold'] is True


def test_docx_heading_levels_follow_outline_properties_and_base_styles(tmp_path):
    from docx.enum.style import WD_STYLE_TYPE
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    doc = Document()
    derived = doc.styles.add_style('Course Section', WD_STYLE_TYPE.PARAGRAPH)
    derived.base_style = doc.styles['Heading 2']
    doc.add_paragraph('Inherited heading', style=derived)

    def outline_level(properties, value):
        outline = OxmlElement('w:outlineLvl')
        outline.set(qn('w:val'), str(value))
        properties.append(outline)

    direct = doc.add_paragraph('Direct heading')
    outline_level(direct._p.get_or_add_pPr(), 2)
    ordinary = doc.add_paragraph('Body override', style=derived)
    outline_level(ordinary._p.get_or_add_pPr(), 9)
    doc.add_heading('Built-in heading', level=1)
    path = tmp_path / 'outline.docx'
    doc.save(path)

    items = parse_document(path)['elements']
    assert [(item['text'], item.get('level')) for item in items] == [
        ('Inherited heading', 2), ('Direct heading', 3), ('Body override', None),
        ('Built-in heading', 1),
    ]


def test_empty_inline_elision_preserves_metadata_and_falls_back_for_meaningful_content(tmp_path):
    from parser import document_parser

    shell = '<!doctype html><html lang="en"><head><title>Course</title></head><body>{}</body></html>'
    plain = shell.format('<i></i>\n<strong></strong>')
    assert document_parser._elide_empty_inline_body(plain) == shell.format('\n')
    path = tmp_path / 'course.html'
    path.write_text(plain, encoding='utf-8')
    parsed = document_parser.parse_document(path)
    assert parsed['metadata']['title'] == 'Course'
    assert parsed['metadata']['language'] == 'en'
    assert parsed['elements'] == []

    for body in ('<i tabindex="2"></i>', '<span lang="invalid!"></span>', '<i>Text</i>', '<!--<i></i>-->'):
        page = shell.format(body)
        assert document_parser._elide_empty_inline_body(page) == page

    styled = plain.replace('</head>', '<style>i {color:red}</style></head>')
    assert document_parser._elide_empty_inline_body(styled) == styled
