import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startApp } from '../src/server.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const demo = fileURLToPath(new URL('./fixtures/tavern.zip', import.meta.url));
const reader = 'dialog.mj-tavern[open]';
const story = '<think>不显示的思考</think><ta_plan>不显示的计划</ta_plan><ta_time>白鹭岛 · 黄昏</ta_time>' +
  '<ta_zh>（她把灯往你这边挪了挪。）当然记得啊，小灯芯。<ta_inner>他还记得那天。</ta_inner></ta_zh>' +
  '<ta_hub>{"characters":[{"name":"南舟","present":true,"stage":"相识多年的朋友"}]}</ta_hub><ta_record>地点：灯塔</ta_record>';

test('桌面完整链路 · 酒馆体验包、检索、继续生成、预设和独立角色卡', async t => {
  const root = mkdtempSync(join(tmpdir(),'meiju-pc-tavern-'));
  const calls = [], errors = [];
  const app = await startApp({ root, port:0, syncPort:0, callModel: async (profile, _key, messages, tools) => {
    calls.push({messages:structuredClone(messages), tools});
    return {message:{content:calls.length === 1 ? story : '天色暗下来了。'},finish:'stop',usage:{}};
  }});
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({viewport:{width:1350,height:860}});
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', e => { if (e.type() === 'error') errors.push(e.text()); });
  const shot = async name => {
    if (process.env.MEIJU_TAVERN_SCREENSHOTS) await page.screenshot({path:join(process.env.MEIJU_TAVERN_SCREENSHOTS, name+'.png')});
  };
  const modal = page.locator(reader);
  const button = name => modal.getByRole('button',{name,exact:true});
  const committed = async () => modal.waitFor({state:'detached'});
  const chat = page.locator('#chat-input');
  const ready = () => page.waitForFunction(() => !document.querySelector('#send').disabled);
  const latest = page.locator('#messages .message.assistant').last();
  try {
    await page.goto(app.url);
    await ready();
    const home = await page.inputValue('#slot-select');
    await chat.fill('给旧槽保留的草稿');
    await page.click('#sidebar-toggle');
    await page.click('#tavern-import');
    await modal.locator('input[type=file]').first().setInputFiles(demo);
    await modal.getByText('连续总结至').waitFor();
    await shot('pc-tavern-import');
    await button('导入新槽位').click();
    await committed();
    await page.getByText('南舟 · 酒馆续聊',{exact:true}).first().waitFor();
    await ready();
    assert.equal(await chat.inputValue(),'');
    assert.equal(await page.locator('#tavern-preset-name').textContent(),'白鹭岛 · 日常');
    assert.equal(await page.locator('#first-speak').isDisabled(),true);
    const newSlot = await page.inputValue('#slot-select');
    assert.notEqual(home,newSlot);
    const slots = await page.evaluate(async () => {
      const r = await fetch('/api/state',{headers:{'X-Agent-Token':document.querySelector('meta[name=agent-token]').content}});
      return (await r.json()).slots;
    });
    const card = slots.find(s=>s.id===newSlot);
    assert.equal(card.phoneSlot,null);
    assert.equal(card.rowCount,66);
    assert.equal(card.summaryCount,2);
    assert.doesNotMatch(JSON.stringify(slots),/小灯芯/);
    assert.equal(calls.length,0);
    await chat.fill('那次停电，你给我取的外号是什么？');
    await chat.press('Enter');
    await latest.locator('.mj-ta-time').waitFor();
    await ready();
    assert.equal(calls.length,1);
    assert.equal(calls[0].tools,undefined);
    const payload = JSON.stringify(calls[0].messages);
    assert.match(payload,/小灯芯/);
    assert.match(payload,/用南舟的口吻自然接话/);
    assert.doesNotMatch(await latest.textContent(),/不显示的|ta_zh/);
    assert.match(await latest.textContent(),/小灯芯/);
    assert.equal(await latest.locator('.mj-ta-panel:visible').count(),0);
    await latest.getByRole('button',{name:'人物关系'}).click();
    assert.match(await latest.innerText(),/相识多年的朋友/);
    await shot('pc-tavern-chat');
    await page.click('#diary-list');
    await page.click('#tavern-history');
    await modal.getByText('最近一次发送').waitFor();
    assert.match(await modal.innerText(),/小灯芯/);
    await shot('pc-tavern-memory');
    await button('历史总结').click();
    assert.match(await modal.innerText(),/风雨过后的早班船/);
    await button('聊天原文').click();
    await modal.getByRole('searchbox').fill('小灯芯');
    await modal.locator('article').filter({hasText:'小灯芯'}).first().waitFor();
    await button('返回').click();
    await committed();
    await page.keyboard.press('Escape');
    const userCount = await page.locator('#messages .message.user').count();
    await chat.press('Enter');
    await latest.getByText('天色暗下来了。',{exact:true}).first().waitFor();
    await ready();
    assert.equal(calls.length,2);
    assert.equal(await page.locator('#messages .message.user').count(),userCount);
    await page.click('#tavern-presets');
    await button('另存并启用').click();
    await committed();
    assert.match(await page.locator('#tavern-preset-name').textContent(),/副本/);
    await page.selectOption('#slot-select',home);
    await page.waitForFunction(()=>document.querySelector('#chat-input').value==='给旧槽保留的草稿');
    await page.waitForFunction(()=>document.querySelector('#session-title').textContent==='新会话');
    await page.selectOption('#slot-select',newSlot);
    await latest.getByText('天色暗下来了。',{exact:true}).first().waitFor();
    assert.equal(await chat.inputValue(),'');
    await page.reload();
    await latest.getByText('天色暗下来了。',{exact:true}).first().waitFor();
    assert.match(await page.locator('#tavern-preset-name').textContent(),/副本/);
    await page.click('#sidebar-toggle');
    await page.click('#tavern-card');
    await modal.locator('input[type=file]').setInputFiles({name:'青禾.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({name:'青禾',description:'旧书店店员。',first_mes:'{{user}}，这本给你。'}))});
    await modal.getByLabel('我的称呼').fill('小夏');
    await modal.getByLabel('对话预设').selectOption('');
    await button('新建槽位并聊天').click();
    await committed();
    await latest.getByText('小夏，这本给你。',{exact:true}).first().waitFor();
    assert.equal(await page.locator('#messages .message').count(),1);
    assert.equal(await page.locator('#tavern-preset-name').textContent(),'栖默认');
    assert.equal(calls.length,2);
    await page.click('#temporary-chat');
    const temp = page.locator('#temporary-chat-dialog');
    await temp.getByRole('button',{name:'插入人设',exact:true}).click();
    await temp.locator('input[type=file]').setInputFiles({name:'丁香.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({spec:'chara_card_v2',data:{name:'丁香',description:'独自在咖啡馆工作。'}}))});
    await temp.getByRole('button',{name:'使用此人设'}).click();
    await temp.getByRole('textbox',{name:'临时消息'}).fill('晚上好');
    await temp.getByRole('button',{name:'发送临时消息'}).click();
    await temp.getByText('天色暗下来了。',{exact:true}).first().waitFor();
    assert.match(JSON.stringify(calls.at(-1).messages),/独自在咖啡馆工作/);
    assert.doesNotMatch(JSON.stringify(calls.at(-1).messages),/旧书店店员|小灯芯/);
    assert.equal(await page.locator('#messages .message').count(),1);
    assert.deepEqual(errors,[]);
  } catch (error) {
    await shot('pc-tavern-error');
    console.error(errors,await page.locator('#toast').textContent(),await page.locator('#status').textContent(),
      await modal.count() ? (await modal.innerText()).slice(-350) : '');
    throw error;
  }
});
