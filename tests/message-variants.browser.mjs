import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
// Run separately with Playwright and Chromium available.
const require = createRequire(import.meta.url);
const playwright = require(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const publicRoot = new URL('../public/', import.meta.url), clone = value => structuredClone(value);
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZfGkAAAAASUVORK5CYII=';
let server, browser, origin;
test.before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture').pathname;
    if (!/^\/[\w.-]*$/.test(path)) { res.writeHead(404); res.end(); return; }
    try { const file = path === '/' ? 'index.html' : path.slice(1); res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript;charset=utf-8' : file.endsWith('.css') ? 'text/css;charset=utf-8' : file.endsWith('.html') ? 'text/html;charset=utf-8' : 'application/octet-stream'); res.end(readFileSync(new URL(file, publicRoot))); }
    catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  browser = await playwright.chromium.launch({ headless: true });
});
test.after(async () => { await browser?.close(); await new Promise(resolve => server.close(resolve)); });
async function open(t, { status = 'idle', closed = false, long = false, viewport = { width: 1280, height: 900 } } = {}) {
  const context = await browser.newContext({ viewport }); t.after(() => context.close());
  const page = await context.newPage(), errors = [], calls = [], groups = new Map();
  page.on('pageerror', error => errors.push(error.message)); t.after(() => assert.deepEqual(errors, []));
  const harness = { defer: false, streamFail: false, navFail: false, calls };
  const session = { id:'s1',slotId:'slot1',title:'窗边的下午',profile:{model:'离线测试模型'},personaVersion:2,personaKey:'小雨',prefixHash:'fixture-prefix-only',chatRevision:'revision-1',status,closed,artifacts:[],approvals:[],usage:{requests:0,measured:0},messages:[
    {role:'user',messageId:'u1',content:[{type:'text',text:'一起去南门'},{type:'image_url',image_url:{url:image}}]},
    {role:'assistant',messageId:'a1',content:'【小雨】\n（她合上书）“好，我们从南门出发。”'},
    {role:'user',messageId:'u2',content:'带上书'}, {role:'assistant',messageId:'a2',content:'“我记得带上了。”'}
  ] };
  if (long) session.messages[1].content = '【小雨】\n（她轻声翻书）“我们慢慢聊。”\n'.repeat(40);
  function metadata() {
    for (const message of session.messages) {
      const group = groups.get(message.messageId), index = group?.selected ?? 0;
      message.versions = {index:index+1,total:group?.items.length||1,previous:index>0?group.items[index-1].id:null,next:group&&index<group.items.length-1?group.items[index+1].id:null};
    }
  }
  function update(variant, text) {
    const index = session.messages.findIndex(message => message.messageId === variant.messageId), original = session.messages[index];
    let group = groups.get(original.messageId);
    if (!group) { group = {selected:0,items:[{id:original.messageId+'v1',messages:clone(session.messages)}]}; groups.set(original.messageId,group); }
    group.items[group.selected].messages = clone(session.messages);
    session.messages = session.messages.slice(0,index);
    if (variant.action === 'edit') {
      const content = Array.isArray(original.content) ? [{type:'text',text},...original.content.filter(part=>part.type!=='text')] : text;
      session.messages.push({...original,content},{role:'assistant',messageId:'a-edit',content:'（她点点头）“这次去河边。”'});
    } else session.messages.push({...original,content:harness.replyText || '【小雨】\n*她换了个方向。*\n“这一版改去图书馆。”'});
    group.selected = group.items.length; group.items.push({id:original.messageId+'v'+(group.items.length+1),messages:clone(session.messages)});
  }
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname.slice(4), body = request.postDataJSON();
    calls.push({path,body});
    const json = (value, status = 200) => route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
    if (path === '/state') return json({config:{permissions:'ask'},slots:[{id:'slot1',name:'小雨',diaryCount:0}],sessions:[{id:'s1',slotId:'slot1',title:session.title,createdAt:1,status:session.status,closed:session.closed}],sync:{enabled:false,devices:[],conflicts:[]}});
    if (path === '/sessions/s1' && request.method() === 'GET') { metadata(); return json(session); }
    if (path === '/sessions/s1/variants') {
      if (harness.navFail) return json({error:'模拟旧窗口冲突，当前版本已保留'},409);
      const group = groups.get(body.messageId), index = group.items.findIndex(item=>item.id===body.targetId);
      group.selected=index;session.messages=clone(group.items[index].messages); session.chatRevision='revision-'+(Number(session.chatRevision.split('-')[1])+1); return json({ok:true,messageId:body.messageId});
    }
    if (path === '/sessions/s1/run') {
      if (harness.runConflict) return json({error:'模拟会话已在其他窗口切换，请核对后重试'},409);
      if (harness.defer) await new Promise(resolve => { harness.resolve=resolve; });
      if (harness.streamFail) return route.fulfill({contentType:'application/x-ndjson',body:JSON.stringify({type:'error',error:'模拟模型暂时不可用，原版本已保留'})+'\n'});
      if (body.variant) update(body.variant,body.text);
      else session.messages.push({role:'user',messageId:'u-new',content:body.text},{role:'assistant',messageId:'a-new',content:'“已经收到新输入。”'});
      if (harness.relocateDone) session.messages.at(-1).messageId += '-changed';
      session.chatRevision='revision-'+(Number(session.chatRevision.split('-')[1])+1);
      return route.fulfill({contentType:'application/x-ndjson',body:[{type:'status',text:'正在生成…'},{type:'message',message:session.messages.at(-1)},...(harness.relocateDone?[{type:'done',messageId:session.messages.at(-1).messageId}]:[])].map(value=>JSON.stringify(value)).join('\n')+'\n'});
    }
    return json({error:'Unexpected fixture request: '+path},404);
  });
  await page.goto(origin); await page.locator('[data-message-id="a1"] .message-actions').waitFor();
  return { page, harness, session };
}
const action = (page,id,kind) => page.locator('[data-message-id="'+id+'"] [data-message-action="'+kind+'"]');
const body = (page,id) => page.locator('[data-message-id="'+id+'"] .message-content');

test('旧回复可重新输出，待生成保留原文并锁定，键盘前后切版恢复完整后续', async t => {
  const {page,harness}=await open(t); harness.defer=true;
  await action(page,'a1','regenerate').click(); await page.getByText('正在输出…',{exact:true}).waitFor();
  assert.match(await body(page,'a1').textContent(),/南门/);
  assert.equal(await page.locator('[data-message-action]:not(:disabled)').count(),0);
  const request=harness.calls.find(call=>call.path.endsWith('/run')).body;
  assert.deepEqual(request,{variant:{messageId:'a1',action:'regenerate',expectedRevision:'revision-1'}});
  harness.resolve(); await page.locator('[data-message-id="a1"] .message-version-index').filter({hasText:'2 / 2'}).waitFor();
  assert.match(await body(page,'a1').textContent(),/图书馆/); assert.equal(await page.locator('.message.user').count(),1);
  await action(page,'a1','prev').focus(); await page.keyboard.press('Enter');
  await page.locator('[data-message-id="u2"]').waitFor(); assert.match(await body(page,'a1').textContent(),/南门/);
  assert.equal(await action(page,'a1','prev').isDisabled(),true);
  await action(page,'a1','next').click(); await page.locator('[data-message-id="u2"]').waitFor({state:'detached'});
  assert.match(await body(page,'a1').textContent(),/图书馆/);
  if(process.env.MEIJU_UI_ARTIFACTS){mkdirSync(process.env.MEIJU_UI_ARTIFACTS,{recursive:true});await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,'desktop-message-variants-1280.png')});}
});

test('真实聊天渲染在重新生成和刷新后仅将角色的单星号描写与括号同色', async t => {
  const {page,harness,session}=await open(t);
  const reply='（看向窗外）*雨停了。*“**走吧**！”\n```text\n*代码示例*\n```';
  harness.replyText=reply;
  await action(page,'a1','regenerate').click();
  await page.locator('[data-message-id="a1"] .message-version-index').filter({hasText:'2 / 2'}).waitFor();
  const content=body(page,'a1');
  const check=async () => {
    assert.equal((await content.innerText()).trim(),'（看向窗外）雨停了。“走吧！”');
    assert.deepEqual(await content.locator('.mj-reading-parenthetical').allTextContents(),['（看向窗外）','雨停了。']);
    assert.equal((await page.locator('[data-message-id="a1"] .chat-code').innerText()).trim(),'*代码示例*');
  };
  await check();
  assert.equal(session.messages.at(-1).content,reply);
  await page.reload();
  await check();
  for (const theme of ['light','dark','image']) {
    const [aside,thought,dialogue]=await content.evaluate((body,theme)=>{
      document.documentElement.dataset.theme=theme;
      const quiet=body.querySelectorAll('.mj-reading-parenthetical');
      return [...quiet,body.querySelector('.mj-reading-prose')].map(node=>getComputedStyle(node).color);
    },theme);
    assert.equal(thought,aside);
    assert.notEqual(thought,dialogue);
  }
  await page.fill('#chat-input','*这是我说的*');
  await page.click('#send');
  assert.equal(await body(page,'u-new').innerText(),'*这是我说的*');
});

test('编辑保留原图并从旧输入重生，当前草稿与尚未发送附件不进入修改请求', async t => {
  const {page,harness,session}=await open(t);
  harness.defer=true;
  await page.locator('#chat-input').fill('还没发出的草稿');
  const png=await page.evaluate(()=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=1;return canvas.toDataURL('image/png');});
  await page.locator('#image-file').setInputFiles({name:'draft.png',mimeType:'image/png',buffer:Buffer.from(png.split(',')[1],'base64')});
  await page.locator('#image-preview img').waitFor();
  await action(page,'u1','edit').click(); assert.match(await page.locator('#message-edit-images').textContent(),/1 张/);
  await page.locator('#message-edit-input').fill('一起去河边'); await page.getByRole('button',{name:'保存并重新生成',exact:true}).click();
  assert.equal(await body(page,'u1').innerText(),'一起去河边');
  assert.equal(await page.locator('[data-message-id="u1"] img').getAttribute('src'),image);
  assert.equal(session.messages[0].content[0].text,'一起去南门');
  assert.equal(await action(page,'u1','edit').isDisabled(),true);
  harness.resolve();
  await page.locator('[data-message-id="u1"] .message-version-index').filter({hasText:'2 / 2'}).waitFor();
  await body(page,'u1').filter({hasText:'一起去河边'}).waitFor();
  assert.equal(await page.locator('#chat-input').inputValue(),'还没发出的草稿');
  assert.equal(await page.locator('#image-preview img').count(),1);
  assert.deepEqual(harness.calls.find(call=>call.path.endsWith('/run')).body,{text:'一起去河边',variant:{messageId:'u1',action:'edit',expectedRevision:'revision-1'}});
  assert.equal(session.messages[0].content.find(part=>part.type==='image_url').image_url.url,image);
  await action(page,'u1','prev').click();
  await body(page,'u1').filter({hasText:'一起去南门'}).waitFor();
  await action(page,'u1','next').click();
  await body(page,'u1').filter({hasText:'一起去河边'}).waitFor();
  assert.equal(await page.locator('#chat-input').inputValue(),'还没发出的草稿');
});

test('生成失败保留旧输出和编辑文字，取消返回原编辑按钮；版本冲突不切走正文', async t => {
  const {page,harness}=await open(t); harness.streamFail=true;
  await action(page,'u1','edit').click(); await page.locator('#message-edit-input').fill('失败后仍在的修订');
  await page.getByRole('button',{name:'保存并重新生成',exact:true}).click();
  await page.locator('#message-edit-error').filter({hasText:'模拟模型暂时不可用'}).waitFor();
  assert.equal(await body(page,'u1').textContent(),'一起去南门');
  assert.equal(await page.locator('#message-edit-input').inputValue(),'失败后仍在的修订'); assert.match(await body(page,'a1').textContent(),/南门/);
  await page.getByRole('button',{name:'取消',exact:true}).click(); assert.equal(await action(page,'u1','edit').evaluate(node=>node===document.activeElement),true);
  harness.streamFail=false; await action(page,'a1','regenerate').click(); await page.locator('[data-message-id="a1"] .message-version-index').waitFor();
  harness.navFail=true; await action(page,'a1','prev').click(); await page.locator('#toast').filter({hasText:'模拟旧窗口冲突'}).waitFor();
  assert.match(await body(page,'a1').textContent(),/图书馆/); assert.equal(await page.locator('[data-message-id="a1"] .message-version-index').textContent(),'2 / 2');
});

test('已结束或正在生成才锁定修改，失败和中断可编辑和重抽，普通发送清空已发送草稿', async t => {
  for (const options of [{closed:true}, {status:'running'}]) {
    const {page} = await open(t,options);
    assert.equal(await page.locator('[data-message-action]:not(:disabled)').count(),0);
  }
  for (const status of ['error', 'interrupted']) {
    const {page} = await open(t,{status});
    assert.equal(await action(page,'u2','edit').isEnabled(),true);
    assert.equal(await action(page,'a2','regenerate').isEnabled(),true);
  }
  const {page,harness}=await open(t); await page.locator('#chat-input').fill('新的普通输入'); await page.getByRole('button',{name:'发送',exact:true}).click();
  await page.locator('[data-message-id="a-new"]').waitFor(); assert.equal(await page.locator('#chat-input').inputValue(),'');
  assert.equal(harness.calls.find(call=>call.path.endsWith('/run')).body.text,'新的普通输入');
  assert.equal(await page.locator('#chat-input').evaluate(node=>node===document.activeElement),true);
});

test('版本栏与编辑弹窗在窄窗口中可见、无横向溢出，取消/恢复焦点可用', async t => {
  const {page}=await open(t,{viewport:{width:760,height:800}});
  await action(page,'a1','regenerate').click(); await page.locator('[data-message-id="a1"] .message-version-index').waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await action(page,'u1','edit').click(); await page.locator('#message-edit-input').fill('多行输入\n保留编辑窗口的空间');
  const box=await page.locator('#message-edit-dialog').boundingBox();assert.ok(box.width<=760&&box.x>=0);
  if(process.env.MEIJU_UI_ARTIFACTS){mkdirSync(process.env.MEIJU_UI_ARTIFACTS,{recursive:true});await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,'desktop-message-edit-760.png')});}
  await page.keyboard.press('Escape'); assert.equal(await action(page,'u1','edit').evaluate(node=>node===document.activeElement),true);
  if(process.env.MEIJU_UI_ARTIFACTS){mkdirSync(process.env.MEIJU_UI_ARTIFACTS,{recursive:true});await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,'desktop-message-variants-760.png')});}
});

test('长旧回复重新生成后保持原阅读锚点，读者焦点不会跳到当前草稿', async t => {
  const {page,harness}=await open(t,{long:true});
  harness.relocateDone=true;
  harness.replyText='【小雨】\n*她换了个方向。*\n“这一版继续慢慢说。”\n'.repeat(70);
  await page.evaluate(()=>document.addEventListener('click',event=>{if(event.target.closest('[data-message-action="regenerate"]')){const row=event.target.closest('.message');window.clickedOffset=row.getBoundingClientRect().top-document.getElementById('chat-scroll').getBoundingClientRect().top;}},true));
  await action(page,'a1','regenerate').click();
  await page.waitForFunction(()=>{const node=document.querySelector('[data-message-id="a1-changed"] [data-message-action="regenerate"]');return node&&!node.disabled;});
  const result=await page.locator('[data-message-id="a1-changed"]').evaluate(row=>({before:window.clickedOffset,after:row.getBoundingClientRect().top-document.getElementById('chat-scroll').getBoundingClientRect().top,focus:document.activeElement.dataset.messageAction}));
  assert.ok(Math.abs(result.before-result.after)<=2,JSON.stringify(result)); assert.equal(result.focus,'regenerate');
});

test('普通请求带分支修订号，接受前409保留草稿附件，可核对后重新发送', async t => {
  const {page,harness}=await open(t); harness.runConflict=true;
  await page.locator('#chat-input').fill('保留这条草稿');
  const png=await page.evaluate(()=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=1;return canvas.toDataURL('image/png');});
  await page.locator('#image-file').setInputFiles({name:'draft.png',mimeType:'image/png',buffer:Buffer.from(png.split(',')[1],'base64')});await page.locator('#image-preview img').waitFor();
  await page.getByRole('button',{name:'发送',exact:true}).click(); await page.locator('#toast').filter({hasText:'其他窗口切换'}).waitFor();
  assert.equal(await page.locator('#chat-input').inputValue(),'保留这条草稿');assert.equal(await page.locator('#image-preview img').count(),1);
  assert.equal(await page.locator('.message.user').count(),2);
  assert.equal(harness.calls.find(call=>call.path.endsWith('/run')).body.expectedRevision,'revision-1');
  harness.runConflict=false;await page.getByRole('button',{name:'发送',exact:true}).click();await page.locator('[data-message-id="a-new"]').waitFor();
  assert.equal(await page.locator('#chat-input').inputValue(),'');assert.equal(await page.locator('#image-preview img').count(),0);
});
