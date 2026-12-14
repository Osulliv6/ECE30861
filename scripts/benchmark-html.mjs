// Run against a local server or an authorized staging deployment.
import { htmlByteBoundary, htmlElementBoundary } from '../tests/fixtures/html-boundary.mjs';
import { parseReport } from '../frontend/core.js';

const [baseArg, ...flags] = process.argv.slice(2);
const concurrencyFlag = flags.find(flag => flag.startsWith('--concurrency='));
const concurrency = concurrencyFlag ? Number(concurrencyFlag.split('=')[1]) : 1;
if (!baseArg || flags.some(flag => flag !== '--cold' && flag !== concurrencyFlag) ||
    new Set(flags).size !== flags.length || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3) {
  throw new Error('Usage: node scripts/benchmark-html.mjs BASE_URL [--cold] [--concurrency=1|2|3]');
}
const base = new URL(baseArg);
if (!['http:', 'https:'].includes(base.protocol)) throw new Error('Expected an HTTP(S) service URL.');
const url = base.href.replace(/\/$/, '');
const started = performance.now();
const health = await fetch(url + '/health', {signal:AbortSignal.timeout(90_000)});
if (!health.ok || (await health.json()).status !== 'ok') throw new Error('Service health check failed.');
console.log(JSON.stringify({case:flags.includes('--cold') ? 'first-request-after-idle' : 'health', ms:Math.round(performance.now() - started)}));

const cases = [
  ['150000-elements', htmlElementBoundary(150_000), 200],
  ['150001-elements', htmlElementBoundary(150_001), 422],
  ['10-mib-text-heavy', htmlByteBoundary(), 200],
];
async function measure([name, bytes, expected], run) {
  const body = new FormData();
  body.set('file', new Blob([bytes], {type:'text/html'}), name + '.html');
  const started = performance.now();
  try {
    const response = await fetch(url + '/analyze', {method:'POST', body, signal:AbortSignal.timeout(30_000)});
    const result = await response.json();
    const ms = Math.round(performance.now() - started);
    const timing = response.headers.get('Server-Timing') || '';
    const intakeMs = timing.match(/\bintake;dur=([\d.]+)/)?.[1];
    const analysisMs = timing.match(/\banalysis;dur=([\d.]+)/)?.[1];
    console.log(JSON.stringify({case:name, run, concurrency, bytes:bytes.length, status:response.status, ms,
      intake_ms:intakeMs === undefined ? null : Number(intakeMs),
      analysis_ms:analysisMs === undefined ? null : Number(analysisMs)}));
    if (response.status !== expected || ms > 30_000) throw new Error(`Expected HTTP ${expected} within 30 seconds.`);
    if (expected === 200) parseReport(result);
    if (expected === 422 && result.code !== 'UNPROCESSABLE_FILE') throw new Error('Expected the HTML complexity error.');
  } catch (error) {
    console.error(JSON.stringify({case:name, run, concurrency, error:error.message, ms:Math.round(performance.now() - started)}));
    process.exitCode = 1;
  }
}
for (const fixture of cases) {
  for (let first = 1; first <= 3; first += concurrency) {
    await Promise.all(Array.from({length:Math.min(concurrency, 4 - first)}, (_, offset) => measure(fixture, first + offset)));
  }
}
