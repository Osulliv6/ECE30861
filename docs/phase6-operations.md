# Team 20 final system and operations

The [Pod F specification](https://drive.google.com/file/d/1IW0OlR8BeQjZMDH9d6aHXUfl73O9buKn/view), including §7, defines the common interface. Its amendments record the agreement of November 22, 2026. Team 20 advertises HTML, PDF, DOCX and TXT. HTML, PDF and DOCX are common to Team 19's published interface. The 150,000-element cap and Word document-default language are covered by §7. The specification retains “10 MB” and this implementation enforces 10 MiB. The team-specific repair operation returns a downloadable copy.

## Runtime and dependencies

```mermaid
flowchart LR
    Browser -->|HTTPS multipart upload| Render[Render HTTPS]
    Grader -->|HTTPS JSON sessions| Render
    Render --> Node[Node API and static frontend]
    Node --> Work[Private temporary directory]
    Work --> Python[Python parser and repair]
    Python -->|Parsed document| Node
    Node --> Engine[WCAG engine]
    Engine -->|Structured findings| Node
    Node -->|JSON report or error| Render
    Node --> Tester[Tester routes and in-memory sessions]
    Tester -->|Common HTTP API| Peer[Target service]
```

- `server.mjs` serves the browser UI, validates uploads and routes requests. `accessibility-parser/integration.mjs` invokes Python, bounds runtime and result size, and cleans up temporary files.
- The parser uses Beautiful Soup, cssselect2, python-docx and PyMuPDF, with dependency ranges in `accessibility-parser/requirements.txt`. The Docker image provides Node 22, Debian Python and local Tesseract English data. OCR classifies likely scans for review. PDF tagging and full reading-order verification require author review.
- `engine/index.mjs` filters findings by the WCAG level and returns the report. `testing/` registers sessions, records verdicts and reports mapped evidence plus measured Node code coverage.
- `openapi/system.yaml` defines the system and team repair extension. `openapi/tester.yaml` defines the tester. An apply request sends the same source and options, the preview token, and the selected edit IDs. Preview tokens expire on server restart. Session reports are held in process memory.

## Deploy and inspect

Build with `docker build -t ada-service .`, start with `docker run --rm -p 8080:8080 ada-service`, and check with `./scripts/smoke-test.sh http://127.0.0.1:8080`. Render builds the repository Dockerfile and exposes public HTTPS. On a change to main, check the Render Deploys page and compare the startup log's `commit` value with the GitHub revision. Local development uses `npm start` after installing the Python dependencies. Set `PYTHON` to the virtualenv interpreter if needed.

Use [live health](https://ece30861-ada.onrender.com/health) and [formats](https://ece30861-ada.onrender.com/formats) for basic checks. Use Render Logs for per-request duration, HTTP status, parser error code and tester outcome counts. A 422 identifies an input the system could not evaluate. A 503 records a processing failure. Compare warm and cold timings separately. See [verification recipes](../tests/PHASE6_REVIEW.md).

On Render the tester accepts its own service URL. Set `TESTER_ALLOWED_TARGETS` to the comma-separated base URLs of approved peer systems before running cross-team tests. On other hosts, set the variable explicitly to enable the allowlist. Use a dedicated test instance without unrelated traffic when collecting coverage for a release.

| Limit | Enforcement and evidence |
|---|---|
| File size, 10 MiB | Node returns structured 413 for over-limit uploads. Integration tests exercise the boundary. |
| HTML complexity, 150,000 elements | Python rejects excessive structure with 422 before building the full tree. T-16 and T-19 cover oversized and exact-limit HTML. |
| Python execution, 25 seconds | The bridge terminates the child on timeout. The local delayed-parser test exercises the 503 path using a reduced timeout. |
| Parser result, 64 MiB | The bridge caps the private output stream and rejects oversized results with 422. The local suite tests a reduced cap. |
| Temporary storage | Render's free filesystem is ephemeral. The app cleans up its request files. The effective filesystem capacity must be checked in the actual environment. |
| Render free instance-hours | Render documents 750 hours per workspace per calendar month. Exhaustion suspends free web services until reset. This is provider evidence. |
| Render compute, request and workspace quotas | Check the actual instance and usage settings before citing memory, CPU, platform request timeout or bandwidth limits for this deployment. No database or model API quota applies to this implementation. |

[Render free service limits](https://render.com/docs/free)

## Failure paths and validation

The request progresses from upload validation to parsing, rule evaluation, then report delivery. Invalid input terminates with a structured 4xx. An unavailable or timed-out parser terminates with a structured 503. Analysis uses the original input. Repair previews edits to a temporary copy, and apply rechecks the selected repaired copy before returning it.

| Failure mode | Detection and mitigation |
|---|---|
| Oversized or complex HTML | Reject early. Watch 413/422 counts and check both sides of the documented boundaries. |
| Python is unavailable or hung | Timeout and structured 503. Inspect service logs. CI simulates both cases and checks cleanup. |
| Render is starting or reaches its compute limit | Health and external latency checks indicate availability. Inspect Render logs and instance metrics. Free-tier limits and cold starts can affect latency. |
| Incomplete PDF extraction | The report can show a manual review note. Check that note against the page and verify reading order with a screen reader. |

Treat successful CI, release identity, live test results and human review as separate evidence in the Phase 6 report.

## Analysis state and report data

```mermaid
flowchart TD
    R[Upload received] -->|Read multipart and enforce type and byte limits| V{Valid upload?}
    V -->|No| E4[Structured 4xx error]
    V -->|Yes| P[Parse and extract document structure]
    P -->|Unprocessable input| E4
    P -->|Unavailable or timed out| E5[Structured 503 error]
    P -->|Parsed elements| W[Apply selected WCAG rules]
    W -->|Engine failure| E5
    W -->|Issues or explicit no-issue result| S[Structured 200 report]
    P -->|Success or failure| C[Delete private temporary files]
```

```mermaid
erDiagram
    UPLOAD ||--|| DOCUMENT : extracts
    DOCUMENT ||--o{ ELEMENT : contains
    DOCUMENT ||--|| REPORT : evaluates_to
    REPORT ||--o{ ISSUE : contains
    ISSUE ||--o| LOCATION : identifies
    TEST_SESSION ||--o| TEST_REPORT : stores_in_memory
    TEST_REPORT ||--o{ VERDICT : contains
    TEST_REPORT ||--o{ COVERAGE_MEASURE : summarizes
    UPLOAD {
        bytes file
        string mime_type
        string wcag_level
    }
    DOCUMENT {
        object metadata
        object parser_info
    }
    ISSUE {
        string wcag_criterion
        string severity
        string description
        string suggested_fix
    }
    LOCATION {
        integer page
        integer line
        string selector
        string snippet
    }
    COVERAGE_MEASURE {
        integer covered
        integer total
        string basis
    }
```

The container's health response includes `X-Release-Commit` when Render supplies a full Git commit. Analysis request logs record bytes, format, intake duration and processing duration without storing document names or contents. Intake includes receipt and multipart validation after the request reaches Node. Processing includes the parser bridge and WCAG evaluation. Times spent before Render hands the request to Node can only be compared against caller measurements or platform logs.

## Fault tree for a valid HTML upload

```mermaid
flowchart TD
    TOP["Cannot return a successful response within 30 seconds"] -->|Any branch| OR1{OR}
    OR1 --> N[Upload or service startup consumes deadline]
    OR1 --> P[Processing fails or exceeds remaining time]
    OR1 --> D[Completed result cannot reach caller]
    N -->|Either| OR2{OR}
    OR2 --> N1[Cold instance wakes too slowly]
    OR2 --> N2[Upload path stalls before Node receives body]
    P -->|Either| OR3{OR}
    OR3 --> P1[Parser dependency fails]
    OR3 --> P2[CPU or memory pressure delays processing]
    D -->|Both| AND1{AND}
    AND1 --> D1[Connection fails during the response]
    AND1 --> D2[Caller cannot retry and finish before deadline]
```

A successful response for the representative valid, in-scope fixture is HTTP 200 with a complete report. A permitted 422 for the above-cap fixture is valid behavior for that separate scenario. The 25-second parser watchdog prevents a stuck child from returning a partial report. It does not control startup, the transfer before parsing, or network delivery; a 503 still counts as a missed success for this tree.
