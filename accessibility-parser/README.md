# Document parser

The Python parser extracts document structure and styling into JSON for the [WCAG engine](../engine/). The engine uses that data to produce findings.

## Supported formats

| Format | What the parser extracts |
| --- | --- |
| HTML | Headings, text runs, images, accessible names, links, form controls, tables, iframes, videos and their caption tracks, positive `tabindex` values, `lang` attributes on page sections, duplicate IDs, title, language, and supported colors from embedded and inline CSS. HTML above 150,000 elements is rejected. |
| DOCX | Paragraphs, heading and outline levels, image descriptions, hyperlinks, tables, headers and footers, metadata, document-default language, and run styling. |
| PDF | Page text, URI links, metadata, and text styling. Tagged PDFs can also supply headings, figure descriptions, and table structure. Scan and reading-order checks can produce page-specific review notes. |
| TXT | Nonempty UTF-8 lines with line locations. |

## Run the parser directly

From this directory, create a virtual environment with Python 3.10 or newer and run the CLI against a checked-in Word fixture.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m parser.cli ../tests/fixtures/documents/course.docx
.venv/bin/python -m pytest -q
```

The CLI prints one JSON object. On failure, it prints `{"error":{"code":"...","message":"..."}}` and exits nonzero. On success, `metadata` contains document properties, `elements` contains extracted records, and `parser_info` describes the extraction and its limitations. The parser uses `metadata.not_extracted` to indicate unavailable information where applicable.

## Integration and limits

- [The Node bridge](integration.mjs) writes the validated upload to a private temporary directory and runs the parser with a 25-second timeout. It enforces a 64 MiB parser output cap and deletes the temporary files after processing. The [system API](../openapi/system.yaml) describes how parser failures become HTTP errors.
- HTML locations use source lines where available. DOCX locations describe document positions rather than rendered pages. PDF locations can include page numbers.
- HTML analysis uses supported embedded and inline CSS. External stylesheets, scripts, custom properties, and some conditional or visual styles are outside the supported checks.
- Word table header detection uses explicit header-row markers. Contrast checks use supported text colors against white.
- PDF structure checks depend on usable tags and page mappings. Optional local Tesseract with English data supports scan classification. Review notes help authors identify pages requiring a closer look.
- The [repair workflow](../README.md#check-and-repair-a-document) applies selected mechanical edits to a copy. Layout, intent, and remaining findings should be reviewed by the author.
