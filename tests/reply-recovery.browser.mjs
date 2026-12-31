import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { startApp } from '../src/server.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');

test('普通会话只在开场可先说话，留空发送与 Enter 续写同一会话，刷新、重试不多发', async t => {
  const root = mkdtempSync(join(tmpdir(), 'meiju-continue-'));
  const requests = [], errors = [];
  let fail = false;
  const app = await startApp({ root, port: 0, syncPort: 0, callModel: async (_profile, _key, messages, tools) => {
    requests.push({ messages, tools });
    if (fail) throw Error('模拟续写中断');
    return { message: { content: '故事第' + requests.length + '段。' }, finish: 'stop', usage: {} };
  } });
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({viewport: {width: 1150, height: 775}});
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(6500);
  const input = page.locator('#chat-input'), start = page.locator('#first-speak'), send = page.locator('#send');
  const success = async n => {
    await page.locator('#messages .assistant').filter({hasText: '故事第' + n + '段。'}).waitFor();
    await page.locator('#send:enabled').waitFor();
    assert.equal(await start.isDisabled(), true);
    assert.equal(requests.length, n);
  };
  await page.goto(app.url);
  await page.waitForFunction(() => document.querySelector('#slot-select').value);
  assert.equal(await start.isEnabled(), true);
  await send.click();
  await input.fill('保留开场草稿');
  await start.click();
  await success(1);
  assert.equal(await input.inputValue(), '保留开场草稿');
  const sessionId = app.store.list('session')[0].id;
  await input.fill(' \n  ');
  await send.click();
  await success(2);
  assert.deepEqual(requests[1].messages.slice(-2), [{role: 'assistant', content: '故事第1段。'}, {role: 'user', content: ''}]);
  assert.equal(requests[1].tools, undefined);
  assert.match(await input.getAttribute('placeholder'), /留空发送/);
  await page.reload();
  await success(2);
  await input.press('Enter');
  await success(3);
  assert.equal(await page.locator('#messages .message.user').count(), 0);
  assert.equal(await page.locator('#messages .message.assistant').count(), 3);
  await page.selectOption('#run-mode', 'work');
  await send.click();
  await page.selectOption('#run-mode', 'auto');
  fail = true;
  await send.click();
  await page.locator('#retry').waitFor();
  await page.locator('#send:enabled').waitFor();
  assert.equal(requests.length, 4);
  fail = false;
  await send.click();
  await success(5);
  assert.deepEqual(requests[4].messages, requests[3].messages);
  assert.equal(app.store.messages(sessionId).filter(row => row.role === 'user' && row.content === '').length, 3);
  await input.fill('门后面是什么？');
  await send.click();
  await success(6);
  assert.equal(await page.locator('#messages .message.user').count(), 1);
  assert.equal(requests[5].messages.at(-1).content, '门后面是什么？');
  assert.equal(app.store.list('session').length, 1);
  await page.click('#header-new-session');
  await page.locator('#first-speak:enabled').waitFor();
  assert.equal(requests.length, 6);
  assert.deepEqual(errors, []);
});

test('真实桌面请求失败后可编辑、切回、直接重新回复、重抽或改发下一句', async t => {
  const root = mkdtempSync(join(tmpdir(),'meiju-recover-'));
  const requests = [], errors = [];
  let reject = false;
  const app = await startApp({root,port:0,syncPort:0,callModel:async (_profile,_key,messages) => {
    requests.push(messages.map(m=>m.content));
    if (reject) throw new Error('模拟连接中断');
    return {message:{content:'第' + requests.length + '次请求成功'},finish:'stop',usage:{}};
  }});
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({viewport:{width:1150,height:775}});
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(4500);
  const user = page.locator('#messages .message.user').last();
  const assistant = page.locator('#messages .message.assistant').last();
  const edit = user.locator('[data-message-action="edit"]');
  const reply = user.locator('[data-message-action="reply"]');
  const reroll = assistant.locator('[data-message-action="regenerate"]');
  const input = page.locator('#chat-input');
  const idle = () => page.waitForFunction(()=>!document.querySelector('#send').disabled);
  const send = async text => { await input.fill(text); await input.press('Enter'); };
  const error = async text => {
    reject = true;
    await send(text);
    await reply.waitFor();
    await idle();
    assert.equal(await edit.isEnabled(),true);
    assert.equal(await page.locator('#retry').isEnabled(),true);
    assert.equal(await page.locator('#status').textContent(),'模拟连接中断');
    reject = false;
  };
  const success = async n => {
    await assistant.getByText('第'+n+'次请求成功',{exact:true}).first().waitFor();
    await idle();
    assert.equal(await page.isVisible('#retry'),false);
    assert.equal(requests.length,n);
  };
  await page.goto(app.url);
  await idle();
  await error('旧句');
  await page.reload();
  await reply.waitFor();
  if (process.env.MEIJU_TAVERN_SCREENSHOTS) await page.screenshot({path:join(process.env.MEIJU_TAVERN_SCREENSHOTS,'pc-tavern-failure.png')});
  await edit.click();
  await page.fill('#message-edit-input','改写后');
  await page.click('#message-edit-form button[type=submit]');
  await success(2);
  assert.equal(requests[1].at(-1),'改写后');
  assert.ok(!requests[1].includes('旧句'));
  await user.locator('[data-message-action="prev"]').click();
  await reply.waitFor();
  await input.fill('下一轮草稿');
  await reply.click();
  await success(3);
  assert.equal(await input.inputValue(),'下一轮草稿');
  assert.equal(requests[2].filter(text=>text==='旧句').length,1);
  assert.equal(await page.locator('#messages .message.user').count(),1);
  await error('报错的第二句');
  assert.equal(await reroll.isEnabled(),true);
  await reroll.click();
  await success(5);
  assert.ok(!requests[4].includes('报错的第二句'));
  await error('不再重试的输入');
  await send('聊点别的');
  await success(7);
  assert.ok(!requests[6].includes('不再重试的输入'));
  assert.equal(requests[6].at(-1),'聊点别的');
  reject = true;
  await page.click('#finish-session');
  await page.getByRole('button',{name:'重试写日记'}).waitFor();
  await idle();
  reject = false;
  await send('先不结束');
  await success(9);
  assert.equal(requests[8].at(-1),'先不结束');
  assert.ok(!requests[8].includes(requests[7].at(-1)));
  assert.deepEqual(errors,[]);
});
