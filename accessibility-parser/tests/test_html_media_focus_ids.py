"""HTML observations for frames, video captions, focus order, language of parts and
duplicate IDs, and the redundant "image of" alt-text repair."""
from docx import Document
from docx.shared import Inches

from parser import parse_document
from parser.remediate import remediate, trim_redundant_alt

PAGE = '''<!doctype html><html lang="en"><head><title>T</title></head><body>
<iframe id="a" src="https://x.example/1"></iframe>
<iframe aria-label="Map" src="https://x.example/2"></iframe>
<iframe title="Hidden" style="display:none"></iframe>
<video src="a.mp4"></video>
<video><source src="b.mp4"><track src="b.vtt"></video>
<video><track kind="descriptions" src="d.vtt"></video>
<div tabindex="0">zero</div><div tabindex="-1">minus</div><span tabindex="4">four</span>
<p lang="de">Hallo</p>
<p id="dup">one</p><p id="dup">two</p><p id="dup" aria-hidden="true">three</p>
<template><p id="dup">template copies do not count</p></template>
</body></html>'''


def of_type(parsed, kind):
    return [e for e in parsed['elements'] if e['type'] == kind]


def test_html_reports_frames_media_focus_languages_and_duplicate_ids(tmp_path):
    path = tmp_path / 'page.html'
    path.write_text(PAGE)
    parsed = parse_document(path)
    assert [(f['labelled'], f['text']) for f in of_type(parsed, 'frame')] == [(False, 'https://x.example/1'), (True, 'Map')]
    assert [(m['has_captions'], m['src']) for m in of_type(parsed, 'media')] == [(False, 'a.mp4'), (True, 'b.mp4'), (False, None)]
    assert [(f['tabindex'], f['text']) for f in of_type(parsed, 'focus_order')] == [(4, 'four')]
    assert [(p['language'], p['text']) for p in of_type(parsed, 'language_part')] == [('de', 'Hallo')]
    duplicates = of_type(parsed, 'duplicate_id')
    assert [(d['id'], d['count'], d['location']) for d in duplicates] == [('dup', 3, {'line': 10, 'selector': '#dup'})]


def test_trim_redundant_alt_keeps_the_description_and_never_empties_it():
    assert trim_redundant_alt('Image of a circuit board') == 'A circuit board'
    assert trim_redundant_alt('a picture of   the lab') == 'The lab'
    assert trim_redundant_alt('Photo of') is None
    assert trim_redundant_alt('Imagery of the sky') is None
    assert trim_redundant_alt('Circuit board') is None
    assert trim_redundant_alt(None) is None


def test_html_alt_repair_skips_images_named_by_aria(tmp_path):
    src = tmp_path / 'page.html'
    src.write_text('<html lang="en"><head><title>T</title></head><body>'
                   '<img src="a.png" alt="Picture of the lab"><img src="b.png" alt="Image of x" aria-label="Lab bench"></body></html>')
    dst = tmp_path / 'out.html'
    result = remediate(src, dst)
    assert [(c['id'], c['before'], c['after']) for c in result['changes']] == [('alt-text-1', 'Picture of the lab', 'The lab')]
    assert [e['alt'] for e in parse_document(dst)['elements'] if e['type'] == 'image'] == ['The lab', 'Lab bench']


def test_docx_alt_repair_edits_the_image_description(tmp_path):
    import base64
    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==')
    (tmp_path / 'dot.png').write_bytes(png)
    doc = Document()
    doc.core_properties.title = 'Lab'
    doc.add_picture(str(tmp_path / 'dot.png'), width=Inches(0.5))
    from docx.oxml.ns import qn
    next(doc.element.body.iter(qn('wp:docPr'))).set('descr', 'Graphic of a resistor')
    src, dst = tmp_path / 'lab.docx', tmp_path / 'out.docx'
    doc.save(src)
    result = remediate(src, dst, language='en')
    assert ('alt-text', 'Graphic of a resistor', 'A resistor') in [(c['id'].rsplit('-', 1)[0], c['before'], c['after']) for c in result['changes']]
    assert [e['alt'] for e in parse_document(dst)['elements'] if e['type'] == 'image'] == ['A resistor']
