import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { startApp } from '../src/server.mjs';
import { saveUserPersona } from '../src/user-persona.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');

test('桌面双开场保留草稿，参考图仅在选中的下一次普通发言附上，历史显示来源', async t => {
  const root = mkdtempSync(join(tmpdir(), 'meiju-opening-choices-'));
  const runs = [], errors = [], calls = [];
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  let response;
  const app = await startApp({ root, port: 0, syncPort: 0, callModel: async (_profile, _key, messages) => {
    calls.push(structuredClone(messages));
    return response || { message: { content: '模拟回答' + calls.length }, finish: 'stop', usage: {} };
  } });
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
  });
  saveUserPersona(app.store, { description:'喜欢散步的旅客', image });
  const references = index => calls[index].flatMap(m => Array.isArray(m.content)
    ? m.content.filter(p => p.type === 'image_url').map(p => p.image_url.url) : []);
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url().endsWith('/run')) runs.push(request.postDataJSON());
  });
  const input = page.locator('#chat-input'), refs = page.locator('#resend-references');
  const ready = async n => {
    await page.locator('#messages .assistant').filter({ hasText: '模拟回答' + n }).waitFor();
    await page.locator('#send:enabled').waitFor();
    assert.equal(runs.length, n);
    assert.equal(calls.length, n);
  };
  await page.goto(app.url);
  await page.locator('#first-speak:enabled').waitFor();
  for (const width of [320, 375, 390, 601, 768, 1150]) {
    await page.setViewportSize({ width, height: 800 });
    const bounds = await page.locator('.composer-footer :is(select, button):visible').evaluateAll(nodes =>
      nodes.map(node => node.getBoundingClientRect().toJSON()));
    assert.equal(bounds.length, 6);
    for (const [i, box] of bounds.entries()) {
      assert.ok(box.left >= 0 && box.right <= width && box.bottom <= 800, '按钮应在视口内 ' + width);
      for (const other of bounds.slice(i + 1)) {
        assert.ok(box.right <= other.left || other.right <= box.left ||
          box.bottom <= other.top || other.bottom <= box.top, '控件不能重叠 ' + width);
      }
    }
  }
  await page.selectOption('#run-mode', 'work');
  assert.equal(await page.isVisible('#opening-choices'), false);
  await page.selectOption('#run-mode', 'auto');
  await input.fill('稍后才要发送的草稿');
  await page.click('#first-speak-diary');
  await ready(1);
  assert.equal(runs[0].firstSpeak, true);
  assert.equal(runs[0].openingMode, 'diary');
  assert.equal(runs[0].text, undefined);
  assert.deepEqual(runs[0].images, []);
  assert.deepEqual(references(0), [image]);
  assert.doesNotMatch(JSON.stringify(calls[0]), /稍后才要发送的草稿/);
  await page.getByText('没有合适的日记，已即时开场', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '稍后才要发送的草稿');
  assert.equal(await page.isVisible('#opening-choices'), false);
  assert.equal(await page.locator('#messages .message.user').count(), 0);
  assert.equal(await page.locator('#messages .conversation-cue').count(), 1);
  await refs.click();
  assert.equal(await refs.getAttribute('aria-pressed'), 'true');
  await input.press('Enter');
  await ready(2);
  assert.equal(runs[1].resendReferences, true);
  assert.deepEqual(references(1), [image]);
  assert.equal(runs[1].openingMode, undefined);
  assert.equal(await refs.getAttribute('aria-pressed'), 'false');
  await input.fill('接着聊');
  await input.press('Enter');
  await ready(3);
  assert.equal(runs[2].resendReferences, undefined);
  assert.deepEqual(references(2), []);
  assert.match(JSON.stringify(calls[2]), /喜欢散步的旅客/);
  await refs.click();
  await page.click('#header-new-session');
  await page.click('#first-speak');
  await ready(4);
  assert.equal(runs[3].firstSpeak, true);
  assert.equal(runs[3].openingMode, 'instant');
  assert.equal(runs[3].resendReferences, undefined);
  assert.deepEqual(references(3), [image]);
  assert.equal(await refs.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('#messages .message.user').count(), 0);
  assert.equal(await page.locator('#messages .opening-note').count(), 0);
  await page.click('#usage-details summary');
  assert.match(await page.locator('#request-outcome').innerText(), /即时开场/);
  assert.match(await page.locator('#context-parts').innerText(), /世界书\s*0 字符/);
  assert.match(await page.locator('#context-parts').innerText(), /图片\s*1 张/);
  await page.click('#usage-details summary');
  const topic = '我们约好下次一起去公园拍照。';
  app.store.addDiary(app.store.list('slot')[0].id, topic, 'opening-fixture');
  for (const [mode, message, finish, source] of [
    ['diary', {content:'I cannot fulfill this request.'}, 'stop', '模型拒答'],
    ['instant', {content:'抱歉，我无法满足这个请求。'}, 'stop', '模型拒答'],
    ['diary', {content:null, refusal:'declined'}, 'stop', '模型拒答'],
    ['instant', {content:null}, 'content_filter', '接口过滤'],
    ['diary', {content:''}, 'stop', '空回复']
  ]) {
    response = { message, finish, usage:{} };
    const before = calls.length;
    await page.click('#header-new-session');
    await page.click(mode === 'diary' ? '#first-speak-diary' : '#first-speak');
    const check = async () => {
      await page.locator('#messages .assistant .opening-note').filter({hasText:'本地开场 · ' + source}).waitFor();
      await page.locator('#send:enabled').waitFor();
      assert.equal(await page.locator('#messages .assistant').count(), 1);
      assert.equal(await page.locator('#messages .opening-note .tag').count(), 0);
      assert.doesNotMatch(await page.locator('#messages').innerText(), /I cannot|无法满足|declined|公园拍照/);
      assert.equal(calls.length, before + 1);
      assert.equal(runs.length, before + 1);
    };
    await check();
    assert.equal(JSON.stringify(calls[before]).includes(topic), mode === 'diary');
    assert.deepEqual(references(before), [image]);
    await page.reload();
    await check();
  }
  assert.deepEqual(errors, []);
});
