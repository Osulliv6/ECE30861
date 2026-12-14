// Run fixed synthetic uploads on loopback-only instances of this release.
// The public analyzer never accepts a fault switch or a parser path from a request.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReport } from '../frontend/core.js';

async function checkUpload(createServer, parserOptions, unavailable = false) {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'ada-tester-'));
  const server = createServer({
    parserOptions:{...parserOptions, tmpRoot, ...(unavailable ? {python:join(tmpRoot, 'missing-python')} : {})},
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const form = new FormData();
    form.append('file', new Blob(['<!doctype html><html lang="en"><head><title>Tester fixture</title></head><body><h1>Tester fixture</h1></body></html>'], {type:'text/html'}), 'fixture.html');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/analyze`, {
      method:'POST', body:form, signal:AbortSignal.timeout(30_000),
    });
    const body = await response.json();
    return {status:response.status, body, cleaned:(await readdir(tmpRoot)).length === 0};
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    await rm(tmpRoot, {recursive:true, force:true});
  }
}

function verdict(test_id, passed, success, failure) {
  return {test_id, outcome:passed ? 'pass' : 'fail', message:passed ? success : failure};
}

export async function runOwnSystemChecks(createServer, parserOptions) {
  const attempted = async unavailable => {
    try { return await checkUpload(createServer, parserOptions, unavailable); }
    catch { return null; }
  };
  const failed = await attempted(true);
  const failureBody = failed?.body;
  const rejected = failed?.status === 503 && failureBody?.code === 'PROCESSING_UNAVAILABLE'
    && typeof failureBody.message === 'string' && !!failureBody.message.trim() && !Object.hasOwn(failureBody, 'issues');
  const successful = await attempted(false);
  let validReport = false;
  if (successful?.status === 200) {
    try { parseReport(successful.body); validReport = true; } catch { /* invalid report */ }
  }
  const cleaned = rejected && failed.cleaned && validReport && successful.cleaned;
  const unavailable = (test_id, message) => ({test_id, outcome:'error', source:'tester', message});
  return [
    !failed ? unavailable('OWN-01', 'The isolated parser-outage check could not complete.') : verdict('OWN-01', rejected,
      'An isolated instance with its parser unavailable returned HTTP 503 PROCESSING_UNAVAILABLE without partial findings.',
      'The isolated parser outage did not produce the expected complete error response.'),
    !failed || !successful ? unavailable('OWN-02', 'The isolated upload cleanup check could not complete.') : verdict('OWN-02', cleaned,
      'The isolated upload directories were empty after both a successful analysis and a controlled parser failure.',
      'Could not verify cleanup after both an isolated successful analysis and a controlled parser failure.'),
  ];
}
