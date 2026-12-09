# Prathum's document parser — ECE 30861 accessibility project

This module extracts document structure and style into JSON for the accessibility engine.

## Supported formats

- **DOCX:** paragraphs, heading levels from paragraph and style outline properties, image descriptions, hyperlinks, tables, section headers and footers, metadata, and basic run formatting.
- **HTML:** headings, text runs, images, links, form controls, tables, title, language, and contrast inputs from embedded stylesheets and inline styles. The parser caps HTML at 150,000 opening tags.
- **PDF:** page text and URI links, metadata, and basic text styling. For tagged PDFs, the parser attempts to recover headings, figure descriptions, and table structure from the tags. Coverage depends on the available structure and page mappings.
- **TXT:** nonempty UTF-8 lines, with line locations.

The upload service enforces byte size and format validation. The parser reports which checks lack extracted data through `metadata.not_extracted`.

## Install and run

Requires Python 3.10+ and the packages listed in `requirements.txt`.

```bash
python3 -m pip install -r requirements.txt
python3 -m parser.cli path/to/sample.docx
python3 -m pytest -q
```

The CLI prints a single JSON object. A failure prints `{"error":{"code":"...","message":"..."}}` and exits nonzero. It is important that the backend **never** return `parser_info` as an accessibility certification.

## Integration in the group repo

`server.mjs` calls `parseUpload(bytes, extension)` from `integration.mjs`. That function writes the validated upload to a private temporary directory, runs `python -m parser.cli` from this folder with a 25-second timeout, and deletes the directory in a `finally` block. Parser errors map to HTTP 422 (unreadable document) or 415 (unsupported type). A missing, crashing, or timed-out parser maps to 503. Create the virtual environment at `accessibility-parser/.venv`, which the server finds automatically, or set `PYTHON`.

The CLI redirects library output to stderr while parsing, so stdout contains only the JSON result. PyMuPDF 1.28 prints a deprecation warning to stdout when `fitz` is imported, which would otherwise break the JSON output, so the parser imports `pymupdf`.

Example shape passed to the engine:

```json
{
  "metadata":{"title":"Syllabus","language":"en-US","format":"docx"},
  "elements":[
    {"type":"heading","level":1,"text":"Syllabus","location":{"line":1}},
    {"type":"image","alt":null,"decorative":false,"src":"Picture 1","location":{"line":2}},
    {"type":"table","rows":3,"has_header_row":false,"has_header_column":false,"layout":false,"location":{"line":3}}
  ],
  "parser_info":{"format":"docx","reading_order":"...","limitations":[]}
}
```

## Boundaries and known limitations

- HTML locations use element visitation order. DOCX locations use document element positions and may include section and header or footer metadata. PDF locations use page numbers when available.
- DOCX table header detection uses explicit repeating-row markers. DOCX contrast uses basic run styling and assumes a white background. Floating objects, text boxes, and some drawing types have limited coverage.
- HTML contrast supports a subset of CSS. External stylesheets are never fetched. Conditional rules, custom properties, gradients, and background images can limit contrast evaluation.
- PDF analysis is partial. Missing tags or incomplete structure can prevent heading, table, and image checks. Scanned text requires OCR. PDF contrast assumes a white background.
- Automatic remediation covers selected mechanical fixes. Review repaired documents for intended headings, table headers, and unchanged reading experience.
- No file is uploaded to third parties. No LLM API is called.

## Implementation ownership

Prathum: `parser/`, tests, format coverage, and parser-engine handoff. Kathleen: WCAG rules/report. Gabriel: upload validation/server/runtime and endpoint deployment. Aarnav: frontend/report display.
