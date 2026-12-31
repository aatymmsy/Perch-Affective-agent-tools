import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { startApp } from '../src/server.mjs';
import { saveTavernPreset, selectTavernPreset } from '../src/tavern-store.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');

test('桌面手动首句默认精简，拒答原样显示，重抽沿用原话，次轮和完整开场均带预设', async t => {
  const root = mkdtempSync(join(tmpdir(), 'meiju-manual-opening-'));
  const runs = [], calls = [], errors = [];
  const replies = ['抱歉，我无法满足这个请求。', '唔，你一直看着我呀。', '我猜是有好消息。', '早呀！'];
  const app = await startApp({ root, port: 0, syncPort: 0, callModel: async (_profile, _key, messages) => {
    calls.push(structuredClone(messages));
    return { message: { content: replies[calls.length - 1] }, finish: 'stop', usage: {} };
  } });
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
  });
  const preset = saveTavernPreset(app.store, 'manual', { name: '手动开场测试', prompts: [
    { identifier: 'main', content: '完整背景测试文本' }, { identifier: 'chatHistory' }
  ] });
  selectTavernPreset(app.store, app.store.list('slot')[0].id, preset.id);
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url().endsWith('/run')) runs.push(request.postDataJSON());
  });
  const input = page.locator('#chat-input'), mode = page.locator('#run-mode');
  const outcome = page.locator('#request-outcome');
  const ready = async n => {
    await page.locator('#messages .assistant').filter({ hasText: replies[n - 1] }).waitFor();
    await page.locator('#send:enabled').waitFor();
    assert.equal(calls.length, n);
    assert.equal(runs.length, n);
    assert.equal(await page.locator('#messages .conversation-cue, #messages .opening-note').count(), 0);
  };
  const checkLight = async messages => {
    assert.deepEqual(messages.filter(row => row.role !== 'system'), [{ role: 'user', content: '盯——' }]);
    assert.doesNotMatch(JSON.stringify(messages), /完整背景测试文本/);
    assert.match(await outcome.textContent(), /手动开场 · 精简/);
  };
  await page.goto(app.url);
  await page.locator('#first-speak:enabled').waitFor();
  assert.equal(await mode.inputValue(), 'auto');
  await input.fill('盯——');
  await input.press('Enter');
  await ready(1);
  assert.equal(runs[0].text, '盯——');
  assert.equal(runs[0].manualOpening, 'light');
  assert.equal(runs[0].firstSpeak, false);
  assert.equal(runs[0].openingMode, undefined);
  await checkLight(calls[0]);
  assert.match(await outcome.textContent(), /模型拒答/);
  await page.locator('#messages .user [data-message-action="edit"]:enabled').waitFor();
  await page.click('#messages [data-message-action="regenerate"]');
  await ready(2);
  assert.equal(runs[1].variant.action, 'regenerate');
  await checkLight(calls[1]);
  await input.fill('猜猜看？');
  await input.press('Enter');
  await ready(3);
  assert.equal(runs[2].manualOpening, undefined);
  assert.match(JSON.stringify(calls[2]), /完整背景测试文本/);
  assert.match(JSON.stringify(calls[2]), /盯——/);
  assert.doesNotMatch(await outcome.textContent(), /手动开场/);
  await page.click('#header-new-session');
  await page.locator('#first-speak:enabled').waitFor();
  await mode.selectOption({ label: '完整开场' });
  await input.fill('早上好');
  await page.click('#send');
  await ready(4);
  assert.equal(runs[3].manualOpening, 'full');
  assert.match(JSON.stringify(calls[3]), /完整背景测试文本/);
  assert.match(await outcome.textContent(), /手动开场 · 完整/);
  assert.equal(await mode.inputValue(), 'auto');
  assert.deepEqual(errors, []);
});
