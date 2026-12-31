import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { startApp } from '../src/server.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const reply = (content, finish = 'stop') => ({ message: { content }, finish, usage: {} });

async function open(t, permission = 'granted') {
  const root = mkdtempSync(join(tmpdir(), 'perch-notify-'));
  const queue = [], errors = [];
  const app = await startApp({ root, port: 0, syncPort: 0, callModel: async () => {
    const item = queue.shift();
    if (!item) throw Error('unexpected model request');
    if (item instanceof Error) throw item;
    return item;
  } });
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
    assert.deepEqual(errors, []);
    assert.equal(queue.length, 0);
  });
  const slot = app.store.list('slot')[0];
  app.store.put('slot', { ...slot, persona: '在小镇的花店工作。' });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  page.on('pageerror', e => errors.push(e.message));
  // No permission requests or notifications reach the host OS.
  await page.addInitScript(initial => {
    window.calls = { requests: 0, notices: [], focused: 0, closed: 0 };
    window.focus = () => calls.focused++;
    window.Notification = initial === 'missing' ? undefined : class {
      static permission = localStorage.getItem('mock-permission') || initial;
      static async requestPermission() {
        calls.requests++;
        this.permission = 'granted';
        localStorage.setItem('mock-permission', this.permission);
        return this.permission;
      }
      constructor(title, options) {
        if (calls.fail) throw new Error('disabled by OS');
        calls.notices.push({ title, options });
        window.lastNotice = this;
      }
      close() { calls.closed++; }
    };
  }, permission);
  await page.goto(app.url);
  await page.waitForFunction(() => document.querySelector('#slot-select').value);
  const button = page.locator('#reply-notifications');
  const count = () => page.evaluate(() => calls.notices.length);
  async function send(...results) {
    queue.push(...results);
    await page.fill('#chat-input', '这句私密消息不要放到通知里');
    await page.click('#send');
    await page.waitForSelector('#send:enabled');
    assert.equal(queue.length, 0);
  }
  return { page, queue, button, count, send };
}

test('回复通知只在主动开启时请求权限，点击可回窗口，关闭后重载仍静音', async t => {
  const { page, button, count, send } = await open(t, 'default');
  await send(reply('私密回复'));
  assert.equal(await page.evaluate(() => calls.requests), 0);
  assert.equal(await count(), 0);
  await button.click();
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => calls.requests), 1);
  await send(reply('第一段', 'length'), reply('第二段'));
  assert.equal(await count(), 1);
  const notice = await page.evaluate(() => calls.notices[0]);
  assert.match(notice.title, /收到新回复/);
  assert.doesNotMatch(JSON.stringify(notice), /私密|第一段|第二段/);
  await page.evaluate(() => lastNotice.onclick());
  assert.deepEqual(await page.evaluate(() => [calls.focused, calls.closed]), [1, 1]);
  await button.click();
  await page.reload();
  await page.waitForSelector('#messages .assistant');
  assert.equal(await button.getAttribute('aria-pressed'), 'false');
  await send(reply('静音后正常聊天'));
  assert.equal(await count(), 0);
  await button.click();
  assert.equal(await page.evaluate(() => calls.requests), 0);
  await page.evaluate(() => { calls.fail = true; });
  await send(reply('通知失败也不要影响聊天'));
  await page.getByText('通知失败也不要影响聊天', { exact: true }).first().waitFor();
  assert.equal(await page.locator('#retry').isVisible(), false);
});

test('拒答、开场回退、空回、错误和日记不通知，成功重试只弹一次', async t => {
  const { page, queue, count, send } = await open(t);
  queue.push(reply('我无法满足你的请求。'));
  await page.click('#first-speak');
  await page.waitForSelector('#send:enabled');
  await page.waitForSelector('#messages .assistant');
  assert.equal(await count(), 0);
  await send(reply('我无法满足你的请求。'));
  await send(reply('<think>没有可见回复</think>'));
  await send(reply('', 'content_filter'));
  await page.waitForSelector('#retry:visible');
  assert.equal(await count(), 0);
  queue.push(reply(''), reply(''));
  await page.click('#retry');
  await page.waitForSelector('#retry:visible');
  assert.equal(await count(), 0);
  queue.push(new Error('模拟超时'));
  await page.click('#retry');
  await page.waitForSelector('#retry:visible');
  assert.equal(await count(), 0);
  queue.push(reply(''), reply('这次有了。'));
  await page.click('#retry');
  await page.waitForSelector('#send:enabled');
  assert.equal(await count(), 1);
  queue.push(reply('写完了日记。'));
  await page.click('#finish-session');
  await page.waitForSelector('#chat-input:disabled');
  assert.equal(await count(), 1);
});

test('重新生成时更新输入和自动标题，切版本与刷新不重复发通知', async t => {
  const { page, queue, count, send } = await open(t);
  await send(reply('好的。'));
  assert.equal(await count(), 1);
  queue.push(reply('我记住这次的改动了。'));
  await page.click('[data-message-action=edit]');
  await page.fill('#message-edit-input', '明天改去海边');
  await page.click('#message-edit-form [type=submit]');
  await page.waitForSelector('#send:enabled');
  assert.equal(await count(), 2);
  for (const selector of ['#session-title', '.session-row.active .session-name', '#messages .user .message-content'])
    assert.equal(await page.locator(selector).textContent(), '明天改去海边');
  queue.push(reply('新的回复'));
  await page.click('[data-message-action=regenerate]');
  await page.waitForSelector('#send:enabled');
  assert.equal(await count(), 3);
  await page.click('.user [data-message-action=prev]');
  await page.waitForSelector('#send:enabled');
  assert.match(await page.locator('#session-title').textContent(), /私密消息/);
  assert.equal(await count(), 3);
  await page.reload();
  await page.waitForSelector('#messages .assistant');
  assert.equal(await count(), 0);
});

test('临时会话只对收到的正常回复发送无正文通知', async t => {
  const { page, queue, count } = await open(t);
  await page.click('#temporary-chat');
  const dialog = page.locator('#temporary-chat-dialog');
  for (const [text, expected] of [['我无法满足你的请求。', 0], ['今天买了一束花。', 1]]) {
    queue.push(reply(text));
    await dialog.getByRole('textbox', { name: '临时消息' }).fill('问候');
    await dialog.getByRole('button', { name: '发送临时消息' }).click();
    await dialog.getByText(text, { exact: true }).waitFor();
    assert.equal(await count(), expected);
  }
});

for (const permission of ['denied', 'missing']) {
  test('通知权限 ' + permission + ' 时不重复申请或阻止聊天', async t => {
    const { page, button, count, send } = await open(t, permission);
    await button.click();
    assert.match(await page.locator('#toast').textContent(), /拦截|不支持/);
    await send(reply('正常接收'));
    assert.equal(await page.evaluate(() => calls.requests), 0);
    assert.equal(await count(), 0);
    await page.waitForSelector('#messages .assistant');
  });
}
