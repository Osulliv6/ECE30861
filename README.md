# ECE 30861 Group ADA Project

Team 20’s accessibility checker analyzes HTML, PDF, DOCX, and UTF-8 plain text. The report identifies supported WCAG 2.1 A or AA findings, shows locations where available, and offers suggested fixes. For selected issues, authors can preview edits and download a repaired copy. The report supports manual review and does not certify ADA or WCAG compliance.

[Open the deployed checker](https://ece30861-ada.onrender.com/) · [Open the deployed tester](https://ece30861-ada.onrender.com/tester) · [Parser guide](accessibility-parser/README.md) · [Operations and system models](docs/phase6-operations.md) · [Verification guide](tests/PHASE6_REVIEW.md)

## Run locally

Use Node.js 22 to match the container and CI. Install Python 3.10 or newer and create the parser’s virtual environment from the repository root.

```sh
python3 -m venv accessibility-parser/.venv
accessibility-parser/.venv/bin/python -m pip install -r accessibility-parser/requirements.txt
npm start
```

Open [the local checker](http://127.0.0.1:3086). The server uses the virtual environment above automatically. Set `PYTHON` to use another interpreter with the required packages. For PDF scan classification, install Tesseract with English language data. The Docker image already includes it.

## Check and repair a document

1. Choose a file and select **WCAG A** or **WCAG AA**. AA is the default and includes contrast checks.
2. Select **Check accessibility** to read the findings or download the JSON report.
3. Select **Preview repairs** to inspect proposed edits. Use **Repair options** to supply a title or language when needed.
4. Select the edits you want and choose **Apply selected edits**. Review the remaining findings and download the repaired copy. **Decline all** dismisses the preview.

The repair feature can close heading gaps, remove empty headings, mark table headers, adjust text contrast, or remove a leading “image of” from alternative text in supported HTML and Word documents. It can also use an author-supplied title or language where needed in HTML, Word, and PDF. Writing alt text, link wording, frame titles, captions, and PDF tagging need author review. Level A excludes automated contrast and empty-heading repairs.

## How the system works

| Component | Responsibility |
| --- | --- |
| [Browser UI](frontend/) | Uploads the selected file, displays findings, and manages repair preview, selection, and downloads. |
| [Node server](server.mjs) | Serves the UI, validates multipart uploads, calls the parser and engine, and returns the report or a structured error. |
| [Python parser](accessibility-parser/) | Extracts metadata, structure, locations, and supported styling. The Node bridge runs it with a 25-second timeout and deletes its private temporary files after processing. |
| [WCAG engine](engine/) | Applies deterministic checks to parsed data and produces the report. |
| [Test interface](testing/) | Runs shared cases against a target service and reports outcomes and coverage. Sessions are held in memory. |

The upload limit is **10 MiB** (10,485,760 bytes). HTML also has a **150,000-element** limit. Above-limit HTML receives a structured 422 with an explanation. HTML style checks use supported embedded and inline CSS. External stylesheets, scripts, and some CSS constructs are outside the analyzer’s scope. PDF tag extraction and scan or reading-order review notes cover selected cases. Word locations use document positions and HTML locations include source lines where available. See the [parser guide](accessibility-parser/README.md) for format-specific limits.

## API and cross-team testing

The [public system base URL](https://ece30861-ada.onrender.com/) and [tester base URL](https://ece30861-ada.onrender.com/tester) are hosted on the same service. These course endpoints require no authentication. Check `/health` first after an idle period.

| System operation | Purpose |
| --- | --- |
| `GET /health` | Returns `{"status":"ok"}`. Render supplies the deployed commit in `X-Release-Commit` when available. |
| `GET /formats` | Lists supported MIME types and the file-size limit. |
| `POST /analyze` | Accepts a multipart `file` and optional `wcag_level`, then returns findings or an explicit no-issue result. |
| `POST /remediate` | Team extension. Accepts the same upload, optional `title`/`language`, and `repair_mode`. Preview returns proposed edits and a `preview_token`. Apply takes that token and a JSON array of IDs in `selected_changes`, then returns the repaired copy and the findings before and after. Use the same file and options for both requests. |
| `POST /test/setup` | Registers a system test session. |
| `GET /test/report?session_id=…` | Returns code coverage measured by the target system for that session. |

The [system OpenAPI contract](openapi/system.yaml) lists request and response shapes, and the [tester OpenAPI contract](openapi/tester.yaml) describes the runner. Analyzer errors use `{code,message}` with HTTP 400, 413, 415, 422, or 503 as appropriate. Test interface errors use `{message,source}`.

To run Team 20’s tester against a registered system, set `TARGET` to its system base URL. The example uses Team 20’s deployed system and requires `curl` and `jq`.

```sh
TESTER=https://ece30861-ada.onrender.com/tester
TARGET=https://ece30861-ada.onrender.com
curl -fsS "$TARGET/health"
SESSION=$(jq -n --arg url "$TARGET" '{target_url:$url}' |
  curl -fsS -H 'Content-Type: application/json' -d @- "$TESTER/test/setup" |
  jq -er .session_id)
jq -n --arg id "$SESSION" '{session_id:$id}' |
  curl -fsS -H 'Content-Type: application/json' -d @- "$TESTER/test/run"
curl -fsS --get --data-urlencode "session_id=$SESSION" "$TESTER/test/report"
```

The runner executes T-01 through T-21 and records pass, fail, skip, or error for each case. Format-specific cases can skip when the target does not advertise the format. Reports include code, component, system, and model coverage. Live Node coverage excludes Python and the frontend, and overlapping sessions can include one another’s activity. The [coverage mapping](testing/pod-spec.json) documents what each mapped test exercises.

## Test and deploy

```sh
npm test
npm run test:coverage
(cd accessibility-parser && .venv/bin/python -m pytest -q)
docker build -t ada-service .
docker run --rm -p 8080:8080 ada-service
# From another shell, after startup:
./scripts/smoke-test.sh http://127.0.0.1:8080
```

The [GitHub Actions workflow](.github/workflows/test.yml) validates the OpenAPI files, checks source syntax, runs both test suites, and smoke-tests the container. See the [operations guide](docs/phase6-operations.md) for configuration, release identity, logs, and resource limits.
