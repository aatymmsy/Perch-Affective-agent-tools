import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { startApp } from '../src/server.mjs';
import { saveTavernPreset } from '../src/tavern-store.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');

test('电脑全局预设、用户文字和参考图跨槽位、重启服务保存，移除后下一轮立即生效', async t => {
  const root = mkdtempSync(join(tmpdir(),'meiju-user-'));
  const calls = [], errors = [];
  const start = () => startApp({ root, port: 0, syncPort: 0, callModel: async (profile, key, messages) => {
    calls.push(messages);
    return { message: { content: '你好呀' + calls.length }, finish: 'stop', usage: {} };
  } });
  let app = await start();
  let browser, page;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root, { recursive:true, force:true }); }
  });
  const [home] = app.store.list('slot'), other = app.store.createSlot('第二个槽位');
  saveTavernPreset(app.store, 'demo', { name:'林间', prompts:[{identifier:'main',content:'林间测试提示词'}, {identifier:'personaDescription'}] });
  const launch = async () => {
    browser = await chromium.launch({headless:true});
    page = await browser.newPage({viewport:{width:1140,height:780}});
    page.setDefaultTimeout(6500);
    page.on('pageerror', e => errors.push(e.message));
  };
  await launch();
  const open = async () => {
    await page.getByRole('button', {name:'人设与用户',exact:true}).click();
    await page.click('#persona-jump');
    assert.ok(await page.locator('#persona-dialog .settings-body').evaluate(el => el.scrollTop > 0));
  };
  const field = () => page.locator('#user-persona-text'), file = page.locator('#user-image-file');
  const save = async () => {
    await page.getByRole('button', { name:'保存用户人设',exact:true }).click();
    await page.locator('#persona-dialog').waitFor({state:'hidden'});
  };
  const say = async (text, n) => {
    await page.fill('#chat-input',text);
    await page.click('#send');
    await page.locator('#messages .assistant').filter({hasText:'你好呀' + n}).waitFor();
    await page.locator('#send:enabled').waitFor();
    assert.equal(calls.length, n);
  };
  await page.goto(app.url);
  await page.click('#sidebar-toggle');
  await page.click('#tavern-presets');
  const modal = page.locator('dialog.mj-tavern[open]');
  await modal.locator('select').first().selectOption('demo');
  await modal.getByRole('button',{name:'保存并启用',exact:true}).click();
  await modal.waitFor({state:'detached'});
  await open();
  await field().fill('我叫小禾，喜欢雨天。');
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 100; canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#cbe2db'; ctx.fillRect(0,0,100,120);
    ctx.fillStyle = '#4f8274'; ctx.beginPath(); ctx.arc(50,46,22,0,Math.PI*2); ctx.fill();
    ctx.fillRect(25,76,50,44);
    return canvas.toDataURL();
  });
  await file.setInputFiles({name:'人物.png',mimeType:'image/png',buffer:Buffer.from(png.split(',')[1],'base64')});
  await page.waitForSelector('#user-image-preview img:visible');
  await file.setInputFiles({name:'太大.png',mimeType:'image/png',buffer:Buffer.alloc(10*1024*1024+1)});
  await page.locator('#persona-form .form-error').filter({hasText:'10 MB'}).waitFor();
  assert.equal(await page.getAttribute('#user-image-preview img','src'), png);
  await save();
  await page.selectOption('#slot-select',other.id);
  await page.waitForFunction(id=>document.querySelector('#slot-select').value===id,other.id);
  await page.selectOption('#run-mode', 'full');
  await say('初次见面',1);
  assert.match(JSON.stringify(calls[0]),/林间测试提示词/);
  assert.match(JSON.stringify(calls[0]),/我叫小禾/);
  assert.equal(JSON.stringify(calls[0]).split(png).length,2);
  // Restart with a fresh browser too: no warm sockets or cached profile data.
  await browser.close();
  await app.close();
  app = await start();
  await launch();
  await page.goto(app.url);
  await page.click('#sidebar-toggle');
  await page.waitForFunction(() => document.querySelector('#tavern-preset-name').textContent === '林间');
  assert.equal(await page.inputValue('#slot-select'),home.id);
  await open();
  assert.equal(await field().inputValue(),'我叫小禾，喜欢雨天。');
  assert.equal(await page.getAttribute('#user-image-preview img','src'),png);
  if (process.env.MEIJU_PERSONA_SCREENSHOTS) await page.locator('#persona-dialog').screenshot({path:join(process.env.MEIJU_PERSONA_SCREENSHOTS,'persona.png')});
  await page.setViewportSize({width:370,height:600});
  assert.equal(await page.locator('#persona-dialog .settings-body').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  if (process.env.MEIJU_PERSONA_SCREENSHOTS) {
    await page.click('#persona-jump');
    await page.screenshot({path:join(process.env.MEIJU_PERSONA_SCREENSHOTS,'persona-small.png')});
  }
  await page.click('#user-image-clear');
  await field().fill('喜欢冬天');
  await save();
  await page.setViewportSize({width:1140,height:780});
  await page.selectOption('#slot-select',other.id);
  await page.locator('#messages .assistant').filter({hasText:'你好呀1'}).waitFor();
  await say('',2);
  assert.match(JSON.stringify(calls[1]),/喜欢冬天/);
  assert.doesNotMatch(JSON.stringify(calls[1]),/小禾|image_url/);
  assert.equal(calls[1].at(-1).content,'');
  assert.equal(app.store.list('session').filter(s=>s.slotId===other.id).length,1);
  await page.click('#persona-button');
  await page.fill('#persona-form [name=persona]','name: 旅行者\ndescription: 喜欢看海');
  await page.locator('#role-image-file').setInputFiles({name:'角色.png',mimeType:'image/png',buffer:Buffer.from(png.split(',')[1],'base64')});
  await page.locator('#role-image-preview img:visible').waitFor();
  await page.getByRole('button',{name:'保存并新开会话',exact:true}).click();
  await page.locator('#persona-dialog').waitFor({state:'hidden'});
  await say('嗨',3);
  assert.match(JSON.stringify(calls[2]),/角色参考图/);
  assert.ok(JSON.stringify(calls[2]).includes(png));
  await page.click('#persona-button');
  await page.locator('#persona-dialog[open]').waitFor();
  assert.equal(await page.getAttribute('#role-image-preview img','src'),png);
  await page.fill('#persona-form [name=persona]','name: 旅行者\ndescription: 喜欢爬山');
  assert.equal(await page.getAttribute('#role-image-preview img','src'),null);
  await page.getByRole('button',{name:'保存并新开会话',exact:true}).click();
  await page.locator('#persona-dialog').waitFor({state:'hidden'});
  await say('你好',4);
  assert.doesNotMatch(JSON.stringify(calls[3]),/角色参考图|image_url/);
  assert.match(JSON.stringify(calls[3]),/喜欢冬天/);
  assert.deepEqual(errors,[]);
});

test('电脑通用导入可直接打开 UTF-16 聊天 JSON，长人设保存后完整回显',async t=>{
  const root=mkdtempSync(join(tmpdir(),'meiju-json-ui-'));
  const app=await startApp({root,port:0,syncPort:0});
  let browser;
  t.after(async()=>{
    // Release browser connections before waiting for the HTTP server to close.
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root,{recursive:true,force:true}); }
  });
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1200,height:820}});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.url);
  await page.click('#sidebar-toggle');
  await page.locator('#slot-select option').first().waitFor({state:'attached'});
  const source={character:{name:'雨天',description:'喜欢旅行'},messages:[
    {role:'user',content:'出发了吗？'},{role:'assistant',content:'下一站去看花。'}
  ]};
  await page.locator('#import-file').setInputFiles({name:'外部聊天.json',mimeType:'application/json',
    buffer:Buffer.from('\uFEFF'+JSON.stringify(source),'utf16le')});
  await page.locator('#messages').filter({hasText:'下一站去看花。'}).waitFor();
  const slot=await page.locator('#slot-select').inputValue();
  assert.equal(app.store.get('slot',slot).name,'雨天');
  assert.equal(app.store.get('slot',slot).phoneSlot,null);
  await page.click('#persona-button');
  const field=page.locator('#persona-form [name=persona]');
  const text='长设定'.repeat(38000)+'末尾确认';
  await field.fill(text);
  await page.getByRole('button',{name:'保存并新开会话',exact:true}).click();
  await page.locator('#persona-dialog').waitFor({state:'hidden'});
  await page.click('#persona-button');
  await page.locator('#persona-dialog[open]').waitFor();
  const actual=await field.inputValue();
  assert.equal(actual.length,text.length);
  assert.ok(actual===text);
  await page.locator('#persona-dialog').evaluate(dialog=>dialog.close());
  const multi={prompts:{first:'喜欢晴天',second:'喜欢雨天'}};
  await page.locator('#import-file').setInputFiles({name:'多人.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify(multi))});
  await page.locator('#persona-dialog[open]').waitFor();
  assert.match(await page.locator('#status').textContent(),/文件已导入/);
  assert.equal(await page.locator('#persona-form [name=personaKey] option').count(),3);
  assert.deepEqual(errors,[]);
});

test('人设覆盖后，世界书窗口中同名的局部书与全局书各自保存',async t=>{
  const root=mkdtempSync(join(tmpdir(),'meiju-books-'));
  const app=await startApp({root,port:0,syncPort:0});
  let browser;
  t.after(async()=>{
    // Release browser connections before waiting for the HTTP server to close.
    try { await browser?.close(); }
    finally { await app.close(); rmSync(root,{recursive:true,force:true}); }
  });
  const {createTavernSlot,localBookList}=await import('../src/tavern-store.mjs');
  const {importWorldInfo,listWorldInfo}=await import('../src/world-info-library.mjs');
  const book={name:'同名',entries:[{constant:true,content:'重复正文'}]};
  const {slot}=createTavernSlot(app.store,{data:{name:'小梨',description:'花店',character_book:book}});
  app.store.updatePersona(slot.id,'云端来客','普通');
  importWorldInfo(app.store,{name:book.name,content:JSON.stringify(book)});
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1140,height:780}});
  page.setDefaultTimeout(8500);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const open=async()=>{
    await page.goto(app.url);
    await page.click('#sidebar-toggle');
    await page.selectOption('#slot-select',slot.id);
    await page.click('#world-info-button');
    await page.locator('#world-info-dialog[open] input[data-local-book=embedded]:enabled').waitFor();
  };
  const local=page.getByRole('checkbox',{name:'启用局部世界书「同名」'});
  const global=page.getByRole('checkbox',{name:'启用全局世界书「同名」'});
  await open();
  assert.ok(await local.isChecked() && await global.isChecked());
  await local.click();
  await page.locator('#world-info-local-list input:enabled:not(:checked)').waitFor();
  assert.equal(localBookList(app.store.get('slot',slot.id)).books[0].enabled,false);
  assert.equal(listWorldInfo(app.store)[0].enabled,true);
  await open();
  assert.ok(!await local.isChecked() && await global.isChecked());
  await global.click();
  await page.locator('#world-info-list input:enabled:not(:checked)').waitFor();
  await local.click();
  await page.locator('#world-info-local-list input:enabled:checked').waitFor();
  await open();
  assert.ok(await local.isChecked() && !await global.isChecked());
  assert.deepEqual(errors,[]);
});
