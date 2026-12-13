// Request logging: one JSON line per request, with no uploaded file names or contents.
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createServer } from '../server.mjs';

test('requests are logged as JSON with status and error code, without private details', async () => {
  const lines = [];
  const release = 'a'.repeat(40);
  const server = createServer({release, log:line => lines.push(line)});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const upload = (bytes, type, name) => { const form = new FormData(); form.append('file', new Blob([bytes], {type}), name); return fetch(`${base}/analyze`, {method:'POST', body:form}); };
    const health = await fetch(`${base}/health`);
    assert.equal(health.headers.get('x-release-commit'), release);
    assert.deepEqual(await health.json(), {status:'ok'});
    await (await fetch(`${base}/`)).text();
    const analysis = await upload(await readFile(new URL('./fixtures/documents/notes.txt', import.meta.url)), 'text/plain', 'student-grades-private.txt');
    assert.match(analysis.headers.get('server-timing'), /^intake;dur=\d+, analysis;dur=\d+$/);
    await analysis.text();
    await (await upload(Buffer.from('MZ'), 'application/x-msdownload', 'student-grades-private.exe')).text();
    await (await fetch(`${base}/test/report?session_id=private-session-id`)).text();
    await new Promise(resolve => setImmediate(resolve));
    const entries = lines.map(line => JSON.parse(line));
    assert.deepEqual(entries.map(e => [e.method, e.path, e.status]), [['POST','/analyze',200], ['POST','/analyze',415], ['GET','/test/report',404]]);
    assert.equal(entries[0].format, 'text/plain');
    assert.ok(entries[0].upload_bytes > 0);
    assert.ok(Number.isInteger(entries[0].intake_ms));
    assert.ok(Number.isInteger(entries[0].processing_ms));
    assert.equal(entries[1].error_code, 'UNSUPPORTED_MEDIA_TYPE');
    assert.equal(entries[2].error_source, 'system');
    assert.ok(entries.every(e => Number.isInteger(e.duration_ms) && !Number.isNaN(Date.parse(e.time))));
    assert.ok(!lines.join('\n').includes('student-grades-private'));
    assert.match(entries[2].detail, /Unknown session/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});


test('an interrupted upload logs the intake stage without a completed response', {timeout:5000}, async () => {
  let disconnected;
  const logged = new Promise(resolve => { disconnected = resolve; });
  const server = createServer({log:line => {
    const entry = JSON.parse(line);
    if (entry.outcome === 'client_disconnected') disconnected(entry);
  }});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let client;
  try {
    const accepted = new Promise(resolve => server.once('request', resolve));
    client = request(`http://127.0.0.1:${server.address().port}/analyze`, {
      method:'POST',
      headers:{'Content-Type':'multipart/form-data; boundary=test', 'Content-Length':1024},
    });
    client.on('error', () => {});
    client.write('--test');
    await accepted;
    client.destroy();
    const entry = await logged;
    assert.equal(entry.upload_stage, 'intake');
    assert.equal(entry.status, undefined);
    assert.equal(entry.processing_ms, undefined);
  } finally {
    client?.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});
