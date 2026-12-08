// V8 precise coverage for the Node system process. Python runs separately and
// is explicitly excluded. Coverage is process-wide, so concurrent sessions can
// observe the same requests.
import {Session} from 'node:inspector/promises';
import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const paths = ['server.mjs', 'accessibility-parser/integration.mjs', ...readdirSync(resolve(root, 'engine')).filter(f => f.endsWith('.mjs')).map(f => `engine/${f}`)];
const files = new Map(paths.map(path => {
  const source = readFileSync(resolve(root, path), 'utf8');
  let offset = 0;
  const starts = [];
  for (const line of source.split('\n')) {
    if (!/^\s*(?:$|\/\/|\/\*|\*|[{}()[\];,]+\s*$)/.test(line)) starts.push(offset + line.search(/\S/));
    offset += line.length + 1;
  }
  return [pathToFileURL(resolve(root, path)).href, {starts, last:starts.map(() => 0)}];
}));
let profiler, epoch = 0, queue = Promise.resolve();
async function sample() {
  if (!profiler) {
    profiler = new Session(); profiler.connect();
    await profiler.post('Profiler.enable');
    await profiler.post('Profiler.startPreciseCoverage', {callCount:true, detailed:true});
  }
  const {result} = await profiler.post('Profiler.takePreciseCoverage');
  const current = ++epoch;
  for (const script of result) {
    const file = files.get(script.url); if (!file) continue;
    const ranges = script.functions.flatMap(f => f.ranges).sort((a,b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
    for (let i = 0; i < file.starts.length; i++) {
      const p = file.starts[i]; let count = 0;
      for (const r of ranges) if (r.startOffset <= p && p < r.endOffset) count = r.count;
      if (count > 0) file.last[i] = current;
    }
  }
  return current;
}
function serialized(fn) { const next = queue.then(fn); queue = next.catch(() => {}); return next; }
export function startCoverage() { return serialized(sample); }
export function reportCoverage(since) { return serialized(async () => {
  await sample(); let covered = 0, total = 0;
  for (const file of files.values()) { total += file.starts.length; covered += file.last.filter(n => n > since).length; }
  return {covered, total, basis:'V8 executable source-line estimate in Node API, parser bridge and WCAG engine since session setup; excludes Python, frontend and tester. Concurrent sessions share process activity.'};
}); }
