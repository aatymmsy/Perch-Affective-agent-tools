import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startApp } from '../src/server.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');

test('日记补全使用当前模型，确认后才请求，可停止，失败暂停，重新打开可续补', async t => {
  const root = mkdtempSync(join(tmpdir(), 'meiju-summary-ui-'));
  writeFileSync(join(root, 'config.json'), JSON.stringify({ model: 'fixture', baseURL: 'https://fixture.invalid/v1' }));
  const calls = [], errors = [];
  let release;
  const app = await startApp({ root, port: 0, syncPort: 0, callModel: async (profile, key, messages, tools, signal) => {
    calls.push(JSON.parse(messages[1].content).diaries[0].text);
    assert.equal(profile.model, 'fixture'); assert.equal(tools, undefined);
    if (calls.length === 1) await new Promise(resolve => {
      release = resolve;
      signal.addEventListener('abort', resolve);
    });
    if (calls.length === 2) throw Error('fixture failure');
    return { message: { content: '测试摘要' }, finish: 'stop', usage: { input: 100, output: 15 } };
  } });
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await app.close(); rmSync(root, { recursive: true, force: true }); });
  const slot = app.store.list('slot')[0];
  slot.save.data.diary = Array.from({ length: 88 }, (_, i) => ({ content: '虚构日记' + i }));
  app.store.put('slot', slot);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => errors.push(error.message));
  const prompts = [];
  page.on('dialog', async d => {
    prompts.push(d.message());
    if (prompts.length === 1) await d.dismiss(); else await d.accept();
  });
  await page.goto(app.url);
  await page.click('#diary-list');
  await page.click('#summary-all');
  assert.match(prompts[0], /4 次请求/); assert.equal(calls.length, 0);
  await page.click('#summary-all');
  await page.click('#summary-stop');
  assert.ok(release); release();
  const note = text => page.locator('#summary-note').filter({ hasText: text }).waitFor();
  await note('已停止'); assert.equal(calls.length, 1);
  await page.click('#summary-all'); await note('暂停'); assert.equal(calls.length, 2);
  await page.click('#content-dialog .content-footer .close');
  await page.click('#diary-list'); await note('已暂停');
  await page.click('#summary-one'); await note('可补 2 批');
  assert.match(prompts.at(-1), /1 次请求/);
  await page.click('#summary-all'); await note('再写 12 篇');
  assert.deepEqual(calls, [0,20,20,40,60].map(i => '虚构日记' + i));
  assert.match(await page.textContent('#summary-usage'), /5 次.*4 次.*400.*60/);
  assert.equal(app.store.list('session').length, 0);
  assert.deepEqual(errors, []);
});
