// Tester side of the cross-team testing interface (POST /test/setup, POST /test/run,
// GET /test/report). It runs this team's suite against any target system's project
// API (/health, /formats, /analyze) and returns one report with results and coverage.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseReport } from '../frontend/core.js';
import { SessionStore, TestInterfaceError, isSessionId } from './system.mjs';

const FIXTURES = new URL('../tests/fixtures/documents/', import.meta.url);
const POD_SPEC = JSON.parse(readFileSync(new URL('./pod-spec.json', import.meta.url), 'utf8'));
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
// Free-tier hosts can take up to a minute to wake, so each target call gets a generous limit.
const CALL_TIMEOUT_MS = 60_000;

class CommunicationError extends Error {}

const pass = message => ({outcome:'pass', message});
const fail = message => ({outcome:'fail', message});
const skip = message => ({outcome:'skip', message});
const error = (source, message) => ({outcome:'error', source, message});
const brief = body => { const text = typeof body === 'string' ? body : JSON.stringify(body); return text.length > 200 ? `${text.slice(0, 199)}…` : text; };

function client(baseUrl, timeoutMs) {
  async function request(method, path, body, requestTimeoutMs = timeoutMs) {
    let response;
    try { response = await fetch(baseUrl + path, {method, body, signal:AbortSignal.timeout(requestTimeoutMs), redirect:'error'}); }
    catch (cause) { throw new CommunicationError(cause.name === 'TimeoutError' ? `${method} ${path} timed out after ${requestTimeoutMs / 1000} s with no response.` : `${method} ${path} failed: ${cause.message}.`); }
    const text = await response.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch { /* keep text for the message */ }
    return {status:response.status, body:parsed};
  }
  return {
    get: path => request('GET', path),
    analyze({bytes, type, name, level = 'AA', file = true, timeoutMs:requestTimeoutMs = timeoutMs}) {
      const form = new FormData();
      if (file) form.append('file', new Blob([bytes], {type}), name);
      form.append('wcag_level', level);
      return request('POST', '/analyze', form, requestTimeoutMs);
    },
  };
}

// A non-matching response is a system error when the target reports a server failure, otherwise a failed expectation.
function unexpected(response, expected) {
  const detail = `Expected ${expected}; received HTTP ${response.status}: ${brief(response.body)}`;
  return response.status >= 500 ? error('system', detail) : fail(detail);
}

function expectReport(response, {includes = [], excludes = [], clean = false} = {}) {
  if (response.status !== 200) return unexpected(response, 'HTTP 200 with an accessibility report');
  try { parseReport(response.body); } catch (e) { return fail(`Report does not match the shared report format: ${e.message}`); }
  const criteria = response.body.issues.map(issue => issue.wcag_criterion);
  const found = criteria.join(', ') || 'none';
  if (clean && criteria.length) return fail(`Expected no issues; received criteria ${found}.`);
  const missing = includes.filter(c => !criteria.includes(c)), extra = excludes.filter(c => criteria.includes(c));
  if (missing.length) return fail(`Expected criteria ${includes.join(', ')}; missing ${missing.join(', ')} (received ${found}).`);
  if (extra.length) return fail(`Expected criteria ${extra.join(', ')} to be absent; received ${found}.`);
  return pass(`Received HTTP 200 with a valid report; criteria: ${found}.`);
}

function expectProjectError(response, status) {
  const message = response.body?.error?.message ?? response.body?.message;
  if (response.status !== status) return unexpected(response, `HTTP ${status} with an error message`);
  if (typeof message !== 'string' || !message.trim()) return fail(`Received HTTP ${status} but the body has no error message: ${brief(response.body)}`);
  return pass(`Received the expected HTTP ${status} error: "${message}"`);
}

// Skips format-specific tests when the target's /formats does not list that format.
const unsupported = (ctx, type) => ctx.formats && !ctx.formats.includes(type) ? skip(`Target does not list ${type} in /formats.`) : null;

const fixture = name => readFileSync(new URL(name, FIXTURES));
const html = (body, head = '') => Buffer.from(`<!doctype html><html lang="en"><head><title>Course page</title>${head}</head><body>${body}</body></html>`);
let largeHtmlFixture;
function largeHtml() {
  if (!largeHtmlFixture) {
    const size = 10 * 1024 * 1024, element = '<i></i>', count = 1_300_000;
    const prefix = '<!doctype html><html lang="en"><head><title>Stress test</title></head><body>', suffix = '</body></html>';
    largeHtmlFixture = Buffer.from(prefix + element.repeat(count) + ' '.repeat(size - prefix.length - element.length * count - suffix.length) + suffix);
  }
  return largeHtmlFixture;
}

export const SUITE = [
  {id:'T-01', name:'Health check reports ok', run:async (api) => {
    const r = await api.get('/health');
    return r.status === 200 && r.body?.status === 'ok' ? pass('Received HTTP 200 with {"status":"ok"}.') : unexpected(r, 'HTTP 200 with {"status":"ok"}');
  }},
  {id:'T-02', name:'Formats lists MIME types and a limit of at least 10 MB', run:async (api, ctx) => {
    const r = await api.get('/formats'), types = r.body?.supported_mime_types, limit = r.body?.max_file_size_mb;
    if (r.status !== 200) return unexpected(r, 'HTTP 200 with supported formats');
    if (!Array.isArray(types) || !types.length || !types.every(t => typeof t === 'string' && t.includes('/'))) return fail(`supported_mime_types must be a nonempty array of MIME types; received ${brief(types)}.`);
    if (typeof limit !== 'number' || limit < 10) return fail(`max_file_size_mb must be a number of at least 10; received ${brief(limit)}.`);
    ctx.formats = types;
    return pass(`Received ${types.length} MIME types and a ${limit} MB limit.`);
  }},
  {id:'T-03', name:'HTML image without alt text is reported under 1.1.1', run:async (api) =>
    expectReport(await api.analyze({bytes:html('<h1>Course</h1><img src="chart.png">'), type:'text/html', name:'missing-alt.html'}), {includes:['1.1.1']})},
  {id:'T-04', name:'Low-contrast text is reported under 1.4.3 at level AA', run:async (api) =>
    expectReport(await api.analyze({bytes:html('<h1>Course</h1><p style="color:#949494">Due Friday at noon.</p>'), type:'text/html', name:'contrast.html', level:'AA'}), {includes:['1.4.3']})},
  {id:'T-05', name:'Level A excludes the AA-only contrast criterion', run:async (api) =>
    expectReport(await api.analyze({bytes:html('<h1>Course</h1><p style="color:#949494">Due Friday at noon.</p>'), type:'text/html', name:'contrast.html', level:'A'}), {excludes:['1.4.3']})},
  {id:'T-06', name:'Accessible HTML returns the no-issue report with a message', run:async (api) =>
    expectReport(await api.analyze({bytes:html('<h1>Course</h1><img src="chart.png" alt="Bar chart of weekly attendance"><p>Welcome to the course.</p>'), type:'text/html', name:'clean.html'}), {clean:true})},
  {id:'T-07', name:'DOCX image without alt text is reported under 1.1.1', run:async (api, ctx) =>
    unsupported(ctx, DOCX) ?? expectReport(await api.analyze({bytes:fixture('course.docx'), type:DOCX, name:'course.docx'}), {includes:['1.1.1']})},
  {id:'T-08', name:'PDF upload returns a valid report', run:async (api, ctx) =>
    unsupported(ctx, 'application/pdf') ?? expectReport(await api.analyze({bytes:fixture('course.pdf'), type:'application/pdf', name:'course.pdf'}))},
  {id:'T-09', name:'Unsupported file type returns 415', run:async (api) =>
    expectProjectError(await api.analyze({bytes:Buffer.from('MZ not a document'), type:'application/x-msdownload', name:'program.exe'}), 415)},
  {id:'T-10', name:'Empty file returns 422', run:async (api) =>
    expectProjectError(await api.analyze({bytes:Buffer.alloc(0), type:'text/html', name:'empty.html'}), 422)},
  {id:'T-11', name:'Corrupt DOCX returns 422', run:async (api, ctx) =>
    unsupported(ctx, DOCX) ?? expectProjectError(await api.analyze({bytes:fixture('corrupt.docx'), type:DOCX, name:'corrupt.docx'}), 422)},
  {id:'T-12', name:'Request without a file returns 400', run:async (api) =>
    expectProjectError(await api.analyze({file:false}), 400)},
  {id:'T-13', name:'Invalid wcag_level returns 400', run:async (api) =>
    expectProjectError(await api.analyze({bytes:html('<h1>Course</h1>'), type:'text/html', name:'level.html', level:'AAA'}), 400)},
  // WCAG 1.4.3 applies to rendered colors, wherever they are declared; most real pages set colors in a stylesheet.
  {id:'T-14', name:'Low-contrast color set in an embedded stylesheet is reported under 1.4.3', run:async (api) =>
    expectReport(await api.analyze({bytes:html('<h1>Course</h1><p class="note">Due Friday at noon.</p>', '<style>.note { color: #949494; }</style>'), type:'text/html', name:'stylesheet-contrast.html', level:'AA'}), {includes:['1.4.3']})},
  // A tagged PDF declares figures in its structure tree; a Figure with no /Alt has no text alternative.
  {id:'T-15', name:'Tagged PDF figure without alt text is reported under 1.1.1', run:async (api, ctx) =>
    unsupported(ctx, 'application/pdf') ?? expectReport(await api.analyze({bytes:fixture('tagged.pdf'), type:'application/pdf', name:'tagged.pdf'}), {includes:['1.1.1']})},
  {id:'T-16', name:'10 MiB HTML with 1.3 million elements returns a report or 422 within 30 seconds', run:async api => {
    const started = performance.now();
    let response;
    try {
      response = await api.analyze({bytes:largeHtml(), type:'text/html', name:'large.html', timeoutMs:30_000});
    } catch (e) {
      return error('system', `Large HTML request did not receive a response within 30 seconds: ${e.message}`);
    }
    const durationMs = Math.round(performance.now() - started);
    if (response.status === 422) {
      const result = expectProjectError(response, 422);
      return result.outcome === 'pass' ? pass(`${result.message} Completed in ${durationMs} ms.`) : result;
    }
    if (response.status === 200) {
      const result = expectReport(response);
      return result.outcome === 'pass' ? pass(`${result.message} Completed in ${durationMs} ms.`) : result;
    }
    return unexpected(response, 'HTTP 200 with a report or HTTP 422 for the complexity limit, within 30 seconds');
  }},
  {id:'T-17', name:'DOCX document-default language is not reported as missing', run:async (api, ctx) => {
    const unsupportedResult = unsupported(ctx, DOCX);
    if (unsupportedResult) return unsupportedResult;
    const response = await api.analyze({bytes:fixture('default-language.docx'), type:DOCX, name:'default-language.docx'});
    return expectReport(response, {excludes:['3.1.1']});
  }},
  {id:'T-18', name:'Unlabeled HTML form control reports 4.1.2; native and ARIA labels pass', run:async api => {
    const source = html('<label for="email">Email</label><input id="email" type="email">'
      + '<span id="search-label">Search</span><input aria-labelledby="search-label">'
      + '<input id="unlabeled" type="text" placeholder="Your name">');
    const response = await api.analyze({bytes:source, type:'text/html', name:'form-labels.html'});
    if (response.status !== 200) return unexpected(response, 'HTTP 200 with only WCAG 4.1.2 for the unlabeled control');
    try { parseReport(response.body); } catch (e) { return fail(`Report does not match the shared report format: ${e.message}`); }
    const issues = response.body.issues;
    if (issues.length !== 1 || issues[0].wcag_criterion !== '4.1.2' || !issues[0].location?.selector?.includes('#unlabeled')) {
      return fail(`Expected only 4.1.2 at the element with id "unlabeled"; received ${issues.map(i => `${i.wcag_criterion}@${i.location?.selector ?? 'document'}`).join(', ') || 'no findings'}.`);
    }
    return pass('Native and ARIA labels were accepted; only the placeholder-only field was reported under 4.1.2.');
  }},
  {id:'T-19', name:'150,000-element HTML boundary responds within 30 seconds; 150,001 is rejected', run:async api => {
    const makeHtml = count => Buffer.from('<!doctype html><html lang="en"><head><title>Boundary</title></head><body>'
      + '<i></i>'.repeat(count - 4) + '</body></html>');
    const started = performance.now();
    let atLimit;
    try {
      atLimit = await api.analyze({bytes:makeHtml(150_000), type:'text/html', name:'150000-elements.html', timeoutMs:30_000});
    } catch (e) {
      return error('system', `150,000-element request did not receive a response within 30 seconds: ${e.message}`);
    }
    const atLimitMs = Math.round(performance.now() - started);
    if (atLimit.status !== 200) return unexpected(atLimit, 'HTTP 200 accessibility report at exactly 150,000 elements');
    const atLimitReport = expectReport(atLimit, {clean:true});
    if (atLimitReport.outcome !== 'pass') return atLimitReport;

    const overStarted = performance.now();
    const over = await api.analyze({bytes:makeHtml(150_001), type:'text/html', name:'150001-elements.html', timeoutMs:30_000});
    const overMs = Math.round(performance.now() - overStarted);
    const rejected = expectProjectError(over, 422);
    if (rejected.outcome !== 'pass') return rejected;
    if (atLimitMs >= 30_000 || overMs >= 30_000) return fail(`Boundary requests exceeded 30 seconds (${atLimitMs} ms, ${overMs} ms).`);
    return pass(`150,000 elements returned a report in ${atLimitMs} ms; 150,001 returned 422 in ${overMs} ms.`);
  }},
  {id:'T-20', name:'Target service uses HTTPS with a valid certificate', run:async (api, ctx) => {
    const target = new URL(ctx.target);
    if (target.protocol !== 'https:') {
      if (['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)) return skip('Local development target uses HTTP; deployed HTTPS must be inspected separately.');
      return fail('The target URL uses HTTP instead of HTTPS.');
    }
    const response = await api.get('/health');
    if (response.status !== 200) return unexpected(response, 'HTTP 200 over HTTPS');
    return pass('Connected to the target over HTTPS with certificate validation; other clients and redirects require separate inspection.');
  }},
  {id:'T-21', name:'HTML nested 20,000 levels deep returns a report or structured rejection', run:async api => {
    const htmlBody = '<h1>Deep</h1>' + '<div>'.repeat(20_000) + 'text' + '</div>'.repeat(20_000);
    const response = await api.analyze({
      bytes:html(htmlBody), type:'text/html', name:'deep.html', timeoutMs:30_000,
    });
    if (response.status === 200) return expectReport(response);
    if (response.status === 422) return expectProjectError(response, 422);
    return unexpected(response, 'HTTP 200 with a report or HTTP 422 with UNPROCESSABLE_FILE');
  }},
];

// Extra cases maintained by this team. They exercise WCAG behavior that is useful
// for comparing implementations, but are kept separate from the default
// cross-team suite until the pod explicitly adopts them.
export const TEAM_EXTENSION_SUITE = [
  {id:'E-01', name:'Wrapped labels, select labels, and ARIA labels name form controls', run:async api => {
    const source = html('<label>Accept policy <input type="checkbox"></label>'
      + '<label for="country">Country</label><select id="country"><option>US</option></select>'
      + '<textarea aria-label="Comments"></textarea><input type="hidden" value="token"><input type="submit" value="Send">');
    return expectReport(await api.analyze({bytes:source, type:'text/html', name:'form-label-variants.html'}), {clean:true});
  }},
  {id:'E-02', name:'Missing aria-labelledby target does not name a form control', run:async api => {
    const source = html('<input id="missing-reference" aria-labelledby="does-not-exist">');
    const response = await api.analyze({bytes:source, type:'text/html', name:'missing-aria-reference.html'});
    if (response.status !== 200) return unexpected(response, 'HTTP 200 with a form-label finding');
    try { parseReport(response.body); } catch (e) { return fail(`Report does not match the shared report format: ${e.message}`); }
    const issues = response.body.issues;
    return issues.length === 1 && issues[0].wcag_criterion === '4.1.2' && issues[0].location?.selector?.includes('#missing-reference')
      ? pass('The unresolved aria-labelledby reference produced only a 4.1.2 finding.')
      : fail(`Expected only 4.1.2 at #missing-reference; received ${issues.map(i => `${i.wcag_criterion}@${i.location?.selector ?? 'document'}`).join(', ') || 'no findings'}.`);
  }},
  {id:'E-03', name:'Data tables need headers while presentation tables are ignored', run:async api => {
    const source = html('<table id="good"><tr><th>Course</th><th>Credits</th></tr><tr><td>ECE</td><td>3</td></tr></table>'
      + '<table id="missing"><tr><td>Course</td><td>Credits</td></tr><tr><td>ECE</td><td>3</td></tr></table>'
      + '<table role="presentation"><tr><td>Decorative layout</td></tr></table>');
    const response = await api.analyze({bytes:source, type:'text/html', name:'table-semantics.html'});
    if (response.status !== 200) return unexpected(response, 'HTTP 200 with a table-header finding');
    try { parseReport(response.body); } catch (e) { return fail(`Report does not match the shared report format: ${e.message}`); }
    const issues = response.body.issues;
    return issues.length === 1 && issues[0].wcag_criterion === '1.3.1' && issues[0].location?.selector?.includes('#missing')
      ? pass('Only the data table without headers was reported under 1.3.1.')
      : fail(`Expected only 1.3.1 at #missing; received ${issues.map(i => `${i.wcag_criterion}@${i.location?.selector ?? 'document'}`).join(', ') || 'no findings'}.`);
  }},
  {id:'E-04', name:'Empty, generic, and raw-URL links have discernible-purpose findings', run:async api => {
    const source = html('<a id="empty" href="/empty"></a><a id="generic" href="/details">click here</a><a id="url" href="https://example.com">https://example.com</a>');
    const response = await api.analyze({bytes:source, type:'text/html', name:'link-purpose.html'});
    if (response.status !== 200) return unexpected(response, 'HTTP 200 with link-purpose findings');
    try { parseReport(response.body); } catch (e) { return fail(`Report does not match the shared report format: ${e.message}`); }
    const issues = response.body.issues;
    return issues.length === 3 && issues.every(i => i.wcag_criterion === '2.4.4')
      ? pass('All three non-descriptive links were reported under 2.4.4.')
      : fail(`Expected three 2.4.4 findings; received ${issues.map(i => i.wcag_criterion).join(', ') || 'no findings'}.`);
  }},
  {id:'E-05', name:'HTML content declared as a PDF is rejected without a report', run:async api => {
    const response = await api.analyze({bytes:html('<h1>Not a PDF</h1>'), type:'application/pdf', name:'mismatched.pdf'});
    return expectProjectError(response, 422);
  }},
];

// Count items exercised by the shared tests or the isolated own-system checks.
function podCoverage(spec, results) {
  if (!spec.items) return {covered:null, total:null, basis:spec.basis};
  const executed = new Set(results.filter(r => r.outcome === 'pass' || r.outcome === 'fail').map(r => r.test_id));
  const items = Object.values(spec.items);
  return {covered:items.filter(tests => tests.some(t => executed.has(t))).length, total:items.length, basis:spec.basis};
}

async function codeCoverage(target, sessionId, timeoutMs) {
  try {
    const r = await client(target, timeoutMs).get(`/test/report?session_id=${encodeURIComponent(sessionId)}`);
    const code = r.body?.coverage?.code;
    if (r.status === 200 && code && typeof code.basis === 'string' && code.basis.trim()) return code;
    return {covered:null, total:null, basis:`Unavailable: target /test/report returned HTTP ${r.status}.`};
  } catch (e) {
    return {covered:null, total:null, basis:`Unavailable: ${e.message}`};
  }
}

function normalizeTarget(value) {
  let url;
  try { url = new URL(value); } catch { throw new TestInterfaceError(400, '"target_url" must be an absolute http(s) URL.', 'tester'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TestInterfaceError(400, '"target_url" must be an http(s) URL without credentials, query, or fragment.', 'tester');
  return url.href.replace(/\/+$/, '');
}

export function createTesterInterface({timeoutMs = CALL_TIMEOUT_MS, suite = SUITE, podSpec = POD_SPEC, ownSystemChecks, allowedTargets} = {}) {
  const sessions = new SessionStore();
  const approvedTargets = allowedTargets && new Set(allowedTargets.map(normalizeTarget));
  const lookup = sessionId => {
    if (!isSessionId(sessionId)) throw new TestInterfaceError(400, 'A nonempty string "session_id" is required.', 'tester');
    const session = sessions.get(sessionId);
    if (!session) throw new TestInterfaceError(404, `Unknown session "${sessionId}".`, 'tester');
    return session;
  };
  return {
    async setup(body) {
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.target_url !== 'string') throw new TestInterfaceError(400, 'Request body must include a string "target_url".', 'tester');
      const target = normalizeTarget(body.target_url), sessionId = randomUUID();
      if (approvedTargets && !approvedTargets.has(target)) {
        throw new TestInterfaceError(403, 'This target is not registered for the course tester.', 'tester');
      }
      let response;
      try {
        response = await fetch(`${target}/test/setup`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({session_id:sessionId, setup:{}}), signal:AbortSignal.timeout(timeoutMs), redirect:'error'});
      } catch (e) {
        throw new TestInterfaceError(500, `System setup at ${target} could not be reached: ${e.name === 'TimeoutError' ? 'timed out' : e.message}.`, 'communication');
      }
      let reply = null;
      try { reply = await response.json(); } catch { /* non-JSON reply handled below */ }
      if (response.status !== 201) {
        // Forward the system's own status, message, and source.
        throw new TestInterfaceError(response.status >= 400 ? response.status : 500, typeof reply?.message === 'string' && reply.message.trim() ? reply.message : `System setup returned HTTP ${response.status}.`, typeof reply?.source === 'string' ? reply.source : 'system');
      }
      if (reply?.session_id !== sessionId) throw new TestInterfaceError(500, 'System setup returned 201 without the supplied session ID.', 'system');
      sessions.set(sessionId, {target, state:'ready', report:null});
      return {status:201, body:{session_id:sessionId}};
    },
    async run(body) {
      const session = lookup(body?.session_id);
      if (session.state !== 'ready') throw new TestInterfaceError(409, `Session "${body.session_id}" has already been run.`, 'tester');
      session.state = 'running';
      const api = client(session.target, timeoutMs), ctx = {formats:null, target:session.target}, results = [];
      const report = () => ({session_id:body.session_id, target_url:session.target, results});
      try {
        for (const test of suite) {
          let result;
          try { result = await test.run(api, ctx); }
          catch (e) { result = e instanceof CommunicationError ? error('communication', e.message) : error('tester', `Test code failed: ${e.message}`); }
          results.push({test_id:test.id, ...result});
        }
        // Snapshot target code coverage before running isolated own-system probes.
        const code = await codeCoverage(session.target, body.session_id, timeoutMs);
        if (ownSystemChecks) results.push(...await ownSystemChecks(session.target));
        const coverage = {
          code,
          component:podCoverage(podSpec.components, results),
          system:podCoverage(podSpec.acceptance_criteria, results),
          model:podCoverage(podSpec.model, results),
        };
        session.report = {...report(), coverage};
        session.state = 'done';
        return {status:200, body:session.report};
      } catch (e) {
        // Abort: keep recorded outcomes and mark every test that did not finish as skipped.
        const done = new Set(results.map(r => r.test_id));
        for (const test of suite) if (!done.has(test.id)) results.push({test_id:test.id, outcome:'skip', message:'Not executed because the tester aborted.'});
        const unavailable = {covered:null, total:null, basis:'Unavailable: the tester aborted before measuring coverage.'};
        session.report = {...report(), coverage:{code:unavailable, component:unavailable, system:unavailable, model:unavailable}};
        session.state = 'aborted';
        throw new TestInterfaceError(500, `The tester aborted: ${e.message}`, 'tester');
      }
    },
    report(sessionId) {
      const session = lookup(sessionId);
      if (!session.report) throw new TestInterfaceError(409, 'The suite has not ended; retry the lookup later.', 'tester');
      return {status:200, body:session.report};
    },
  };
}
