from docx import Document
from docx.enum.style import WD_STYLE_TYPE
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor

from parser import parse_document


def test_docx_inherits_size_and_color_from_character_and_paragraph_styles(tmp_path):
    doc = Document()
    base = doc.styles.add_style('Course Body', WD_STYLE_TYPE.PARAGRAPH)
    base.font.size = Pt(22)
    base.font.color.rgb = RGBColor.from_string('406080')
    paragraph_style = doc.styles.add_style('Course Note', WD_STYLE_TYPE.PARAGRAPH)
    paragraph_style.base_style = base
    character_style = doc.styles.add_style('Course Emphasis', WD_STYLE_TYPE.CHARACTER)
    character_style.font.color.rgb = RGBColor.from_string('884422')

    doc.add_paragraph('Paragraph style', style=paragraph_style)
    doc.add_paragraph(style=paragraph_style).add_run('Character style', style=character_style)
    run = doc.add_paragraph(style=paragraph_style).add_run('Direct format', style=character_style)
    run.font.size = Pt(12)
    run.font.color.rgb = RGBColor.from_string('102030')

    path = tmp_path / 'styled.docx'
    doc.save(path)
    items = parse_document(path)['elements']
    assert [(item['text'], item.get('font_size_pt'), item.get('color')) for item in items] == [
        ('Paragraph style', 22, '#406080'),
        ('Character style', 22, '#884422'),
        ('Direct format', 12, '#102030'),
    ]


def test_docx_explicit_automatic_color_blocks_style_color(tmp_path):
    doc = Document()
    style = doc.styles.add_style('Colored', WD_STYLE_TYPE.PARAGRAPH)
    style.font.color.rgb = RGBColor.from_string('AAAAAA')
    run = doc.add_paragraph(style=style).add_run('Automatic color')
    color = OxmlElement('w:color')
    color.set(qn('w:val'), 'auto')
    run._r.get_or_add_rPr().append(color)

    path = tmp_path / 'automatic.docx'
    doc.save(path)
    item = parse_document(path)['elements'][0]
    assert 'color' not in item


def test_docx_inherited_theme_color_does_not_use_cached_rgb(tmp_path):
    from docx.enum.dml import MSO_THEME_COLOR

    doc = Document()
    base = doc.styles.add_style('Base Color', WD_STYLE_TYPE.PARAGRAPH)
    base.font.color.rgb = RGBColor.from_string('333333')
    styled = doc.styles.add_style('Theme Color', WD_STYLE_TYPE.PARAGRAPH)
    styled.base_style = base
    styled.font.color.rgb = RGBColor.from_string('AAAAAA')
    styled.font.color.theme_color = MSO_THEME_COLOR.ACCENT_1
    doc.add_paragraph('Theme-dependent color', style=styled)
    path = tmp_path / 'theme.docx'
    doc.save(path)
    assert 'color' not in parse_document(path)['elements'][0]
