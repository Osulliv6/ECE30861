import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {createServer} from '../server.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');
const server = createServer({log() {}});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error));
  await page.goto(base);
  await page.locator('#file-input').setInputFiles({
    name:'course-draft.html',
    mimeType:'text/html',
    buffer:Buffer.from('<!doctype html><html lang="en"><head><title>Course draft</title></head><body><h1>Course draft</h1><h3>Readings</h3><p style="color:#aaa;background:#fff">Due Friday</p><img src="diagram.png"></body></html>'),
  });
  await page.locator('#analyze-button').click();
  await page.locator('#findings').getByText('An image has no alternative text.').waitFor();
  assert.equal(await page.locator('#repair-button').isEnabled(), true);
  await page.route('**/remediate', route => route.fulfill({
    status:503,
    json:{code:'PROCESSING_UNAVAILABLE',message:'Try again'},
  }), {times:1});
  await page.locator('#repair-button').click();
  await page.locator('#notice').waitFor();
  assert.equal(await page.locator('#findings').getByText('An image has no alternative text.').isVisible(), true);
  await page.locator('#repair-button').click();
  const contrast = page.locator('#preview-changes li').filter({hasText:'contrast'});
  await contrast.getByText('Review', {exact:true}).waitFor();
  await contrast.locator('input').check();
  await page.locator('#wcag-level').selectOption('A');
  assert.equal(await page.locator('#repair-preview').isVisible(), false);
  await page.locator('#wcag-level').selectOption('AA');
  await page.locator('#repair-button').click();
  await contrast.locator('input').check();
  await page.route('**/remediate', route => route.fulfill({
    status:503,
    json:{code:'PROCESSING_UNAVAILABLE',message:'Try again'},
  }), {times:1});
  await page.locator('#apply-repairs').click();
  await page.locator('#notice').waitFor();
  assert.equal(await contrast.locator('input').isChecked(), true);
  assert.equal(await page.locator('#findings').getByText('An image has no alternative text.').isVisible(), true);
  await page.locator('#apply-repairs').click();
  await page.locator('#download-repaired').waitFor();
  assert.equal(await page.locator('#findings').getByText('An image has no alternative text.').isVisible(), true);
  assert.equal(await page.locator('#findings').getByText('contrast ratio', {exact:false}).count(), 0);
  await page.getByText('Findings before repair', {exact:true}).click();
  assert.match(await page.locator('#repair-before-findings').innerText(), /contrast ratio/);
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#download-repaired').click();
  const download = await downloadEvent;
  const output = await readFile(await download.path(), 'utf8');
  assert.match(output, /<h3>Readings<\/h3>/);
  assert.match(output, /Due Friday/);
  const repairedPage = await browser.newPage();
  await repairedPage.setContent(output);
  assert.equal(await repairedPage.locator('p').evaluate(paragraph => getComputedStyle(paragraph).color), 'rgb(118, 118, 118)');
  assert.deepEqual(errors, []);
  console.log('Browser workflow passed');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
