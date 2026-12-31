import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
const require = createRequire(import.meta.url);
const playwright = require(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const publicRoot = new URL('../public/', import.meta.url);
const files = new Set(['/style.css', '/reading-style.css', '/appearance.css', '/appearance.js', '/dialogue-reading.js']);
let server, browser, origin;
const fixtureScript = `<script>
// This isolated shell omits app.js. Show the sidebar to exercise its appearance controls.
document.getElementById('workspace-sidebar').hidden=false;
document.getElementById('sidebar-toggle').hidden=true;
const messages=document.getElementById('messages');messages.replaceChildren();
function row(role,text){const box=document.createElement('article');box.className='message '+role;const body=document.createElement('div');body.className='message-content';body.textContent=text;box.append(body);messages.append(box);return body;}
row('user','请一起看看今日的安排。');const body=row('assistant','“我们从这里开始。”（她轻轻点头(看向清单)）\\n已完成目录检查，正在整理下一步。');
const link=document.createElement('a');link.href='#local';link.textContent='（原样链接）';body.append(' ',link);
const heart=document.createElement('details');heart.className='character-heart';heart.open=true;const summary=document.createElement('summary');summary.textContent='角色心声';const heartBody=document.createElement('div');heartBody.className='message-content';heartBody.textContent='这是公开的角色感受。';heart.append(summary,heartBody);body.parentElement.append(heart);
row('tool','工具结果：已读取本地测试夹具。');
const code=document.createElement('pre');code.className='chat-code';code.textContent='const example = "(原样代码)";';body.parentElement.append(code);
const work=document.createElement('article');work.className='message work-progress';const title=document.createElement('div');title.className='work-progress-heading';title.textContent='工作进度';const events=document.createElement('ol');events.className='work-events';const event=document.createElement('li');event.className='work-event';event.textContent='已完成：读取测试夹具。';events.append(event);work.append(title,events);messages.append(work);
document.getElementById('settings-button').onclick=()=>document.getElementById('settings-dialog').showModal();
document.addEventListener('DOMContentLoaded',()=>MeijuDialogueReading.format(body));
</script>`;
test.before(async () => {
  server = createServer((req, res) => {
    if (files.has(req.url)) { res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css;charset=utf-8' : 'text/javascript;charset=utf-8'); res.end(readFileSync(new URL(req.url.slice(1), publicRoot), 'utf8')); return; }
    const shell = readFileSync(new URL('index.html', publicRoot), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const html = shell.replace('</head>', '<link rel="stylesheet" href="/reading-style.css"><link rel="stylesheet" href="/appearance.css"><script src="/dialogue-reading.js" defer></script><script src="/appearance.js" defer></script></head>').replace('</body>', fixtureScript + '</body>');
    res.setHeader('Content-Type', 'text/html;charset=utf-8'); res.end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  browser = await playwright.chromium.launch({ headless: true });
});
test.after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); });
async function open(t, options = {}, init) {
  const context = await browser.newContext({ viewport: {width:1280,height:900}, colorScheme:'light', ...options }); t.after(() => context.close());
  if (init) await context.addInitScript(init);
  const page = await context.newPage(), errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message)); page.on('request', request => { if (request.method() !== 'GET') writes.push(request.url()); });
  await page.goto(origin); await page.waitForSelector('#mj-appearance', {state:'attached'});
  t.after(() => { assert.deepEqual(errors, []); assert.deepEqual(writes, []); }); return {page,context};
}
const menu = async page => { if(await page.locator('#mj-appearance').isHidden()) await page.getByRole('button',{name:'外观',exact:true}).click(); };
const choose = async (page, mode) => { await menu(page);const button=page.locator(`[data-appearance-choice="${mode}"]`);if(await button.getAttribute('aria-pressed')!=='true')await button.click(); };
const custom = async (page, enabled=true) => {await menu(page);await page.locator('#mj-appearance-custom').setChecked(enabled);};
const theme = page => page.locator('html').getAttribute('data-theme');
async function picture(page) {
  const data = await page.evaluate(() => { const canvas=document.createElement('canvas');canvas.width=240;canvas.height=120;const context=canvas.getContext('2d');context.fillStyle='#b57e53';context.fillRect(0,0,120,120);context.fillStyle='#6c93a0';context.fillRect(120,0,120,120);return canvas.toDataURL('image/png').split(',')[1]; });
  return {name:'local-fixture.png',mimeType:'image/png',buffer:Buffer.from(data,'base64')};
}
async function upload(page) {
  await custom(page); await page.locator('.appearance-custom input[type=file]').setInputFiles(await picture(page));
  await page.waitForFunction(() => document.querySelector('.appearance-background img')?.naturalWidth === 240);
}
function contrast(a,b) {
  const luminance = rgb => rgb.slice(0,3).map(n=>{const c=n/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;}).reduce((n,c,i)=>n+c*[.2126,.7152,.0722][i],0);
  const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);
}
function onePixelRGB(png) {
  const chunks=[];let color;
  for(let offset=8;offset<png.length;){const size=png.readUInt32BE(offset),type=png.toString('ascii',offset+4,offset+8);if(type==='IHDR'){assert.equal(png.readUInt32BE(offset+8),1);assert.equal(png.readUInt32BE(offset+12),1);assert.equal(png[offset+16],8);color=png[offset+17];}if(type==='IDAT')chunks.push(png.subarray(offset+8,offset+8+size));offset+=size+12;}
  assert.ok(color===2||color===6);return [...inflateSync(Buffer.concat(chunks)).subarray(1,4)];
}

test('appearance is a collapsed button immediately right of export; palette defaults dark and keyboard closes/returns focus', async t => {
  const {page} = await open(t, {colorScheme:'dark'});
  assert.equal(await theme(page), 'dark');assert.equal(await page.locator('#mj-appearance').isHidden(),true);
  assert.equal(await page.locator('#export-save').evaluate(el=>el.nextElementSibling.id),'appearance-toggle');
  await menu(page);assert.deepEqual(await page.locator('.appearance-choice').allTextContents(), ['跟随系统','深色','浅色']);
  await page.locator('[data-appearance-choice=light]').focus();await page.keyboard.press('Space');assert.equal(await theme(page),'light');
  await page.keyboard.press('Escape');assert.equal(await page.locator('#mj-appearance').isHidden(),true);assert.equal(await page.locator('#appearance-toggle').evaluate(el=>el===document.activeElement),true);
  await page.reload(); await page.waitForSelector('#mj-appearance',{state:'attached'}); assert.equal(await theme(page), 'light');
  assert.equal(await page.evaluate(()=>localStorage.getItem('meiju.appearance')), 'light');
  await menu(page);await page.locator('#chat-input').click();assert.equal(await page.locator('#mj-appearance').isHidden(),true);
});

test('system changes apply only when following system, including cross-tab preference updates', async t => {
  const {page,context} = await open(t);
  await choose(page,'system'); assert.equal(await theme(page),'light');
  await page.emulateMedia({colorScheme:'dark'}); await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
  await choose(page,'dark'); await page.emulateMedia({colorScheme:'light'}); assert.equal(await theme(page),'dark');
  await choose(page,'light'); await page.emulateMedia({colorScheme:'dark'}); assert.equal(await theme(page),'light');
  const second=await context.newPage();await second.goto(origin);await second.waitForSelector('#mj-appearance',{state:'attached'});
  await choose(second,'dark');await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
});

test('dark body/heart/link/tool text is pure white; parentheses off-white with readable surfaces and dialogs', async t => {
  const {page} = await open(t); await choose(page,'dark');
  const colors = await page.evaluate(()=>{
    const style=selector=>{const s=getComputedStyle(document.querySelector(selector));return {color:s.color,background:s.backgroundColor,weight:s.fontWeight};};
    return {prose:style('.mj-reading-prose'),paren:style('.mj-reading-parenthetical'),heart:style('.character-heart .message-content'),link:style('.message-content a'),user:style('.message.user .message-content'),tool:style('.message.tool'),work:style('.work-event'),dialog:style('#settings-dialog'),input:style('#settings-dialog input')};
  });
  for(const name of ['prose','heart','link','user','tool','work'])assert.equal(colors[name].color,'rgb(255, 255, 255)',name);
  assert.equal(colors.paren.color,'rgb(214, 217, 223)');assert.equal(colors.prose.weight,'550');assert.equal(colors.paren.weight,'400');
  assert.ok(contrast([214,217,223],[23,29,27])>=4.5);assert.ok(contrast([255,255,255],[32,42,36])>=4.5);
  await page.getByRole('button',{name:/模型与权限/}).click(); assert.equal(await page.locator('#settings-dialog').evaluate(d=>d.open),true);
  assert.equal(await page.locator('#settings-dialog').evaluate(d=>getComputedStyle(d).color),'rgb(255, 255, 255)');
  if(process.env.MEIJU_UI_ARTIFACTS){mkdirSync(process.env.MEIJU_UI_ARTIFACTS,{recursive:true});await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,'appearance-dark-dialog.png')});}
});

test('custom image is a local Blob persisted in IndexedDB; cover/center, scale and fit survive resize/zoom/reload', async t => {
  const {page}=await open(t);await upload(page);
  assert.equal(await theme(page),'dark');assert.match(await page.locator('.appearance-background img').getAttribute('src'),/^blob:/);
  const range=page.locator('#mj-appearance-scale');await range.focus();await range.press('End');assert.equal(await range.inputValue(),'180');
  assert.equal(await page.locator('.appearance-scale-label output').textContent(),'180%');
  await page.getByRole('button',{name:'适应窗口',exact:true}).click();assert.equal(await range.inputValue(),'100');
  for(const viewport of [{width:740,height:700},{width:1600,height:1000}]){
    await page.setViewportSize(viewport);
    const dimensions=await page.locator('.appearance-background').evaluate(el=>({width:el.getBoundingClientRect().width,height:el.getBoundingClientRect().height,fit:getComputedStyle(el.firstChild).objectFit,position:getComputedStyle(el.firstChild).objectPosition}));
    assert.deepEqual(dimensions,{width:viewport.width,height:viewport.height,fit:'cover',position:'50% 50%'});
  }
  await page.evaluate(()=>document.documentElement.style.zoom='1.25');
  assert.equal(await page.locator('.appearance-background').evaluate(el=>Math.abs(el.getBoundingClientRect().width-innerWidth)<2),true);
  await page.reload();await page.waitForFunction(()=>document.querySelector('.appearance-background img')?.naturalWidth===240);
  assert.equal(await page.locator('html').getAttribute('data-appearance'),'dark');assert.equal(await page.locator('html').getAttribute('data-background'),'custom');
  assert.equal(await page.evaluate(()=>localStorage.getItem('meiju.appearance.background')),'true');assert.equal(await page.evaluate(()=>localStorage.getItem('meiju.appearance.scale')),'1');
  if(process.env.MEIJU_UI_ARTIFACTS){await page.setViewportSize({width:1280,height:900});mkdirSync(process.env.MEIJU_UI_ARTIFACTS,{recursive:true});await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,'appearance-custom-image.png')});}
});

test('slow image decode/save never overrides a newer user theme choice; invalid files keep saved background', async t => {
  const {page}=await open(t);await custom(page);
  await page.evaluate(()=>{const original=Image.prototype.decode;Image.prototype.decode=async function(){await new Promise(r=>setTimeout(r,250));return original.call(this);};});
  await page.locator('.appearance-custom input[type=file]').setInputFiles(await picture(page));await choose(page,'light');
  await page.waitForFunction(()=>document.querySelector('.appearance-background img')?.naturalWidth===240);
  assert.equal(await page.locator('html').getAttribute('data-appearance'),'light');assert.equal(await theme(page),'light');
  assert.equal(await page.locator('html').getAttribute('data-background'),'custom');const before=await page.locator('.appearance-background img').getAttribute('src');
  await page.locator('.appearance-custom input[type=file]').setInputFiles({name:'broken.png',mimeType:'image/png',buffer:Buffer.from('not an image')});
  await page.waitForFunction(()=>document.querySelector('.appearance-note').classList.contains('appearance-error'));
  assert.equal(await page.locator('.appearance-background img').getAttribute('src'),before);
  await page.getByRole('button',{name:'移除',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('.appearance-background img').hasAttribute('src'));
  await page.reload();await page.waitForSelector('#mj-appearance',{state:'attached'});assert.equal(await page.locator('.appearance-background img').getAttribute('src'),null);
});

test('storage failure still allows local theme/image use and narrow sidebar controls remain reachable', async t => {
  const {page}=await open(t,{viewport:{width:740,height:500}},()=>{Object.defineProperty(window,'indexedDB',{get(){return undefined;}});Object.defineProperty(window,'localStorage',{get(){throw new Error('blocked');}});});
  await choose(page,'dark');assert.equal(await theme(page),'dark');await upload(page);
  await page.waitForFunction(()=>document.querySelector('.appearance-note').textContent.includes('无法持久保存'));
  await page.getByRole('button',{name:'适应窗口',exact:true}).scrollIntoViewIfNeeded();
  assert.equal(await page.getByRole('button',{name:'适应窗口',exact:true}).isVisible(),true);
  assert.equal(await page.locator('.appearance-control').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  assert.equal(await page.locator('.sidebar').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
});

test('custom sidebar reset/status remain reachable at 740px and 620px heights without scrolling main chat', async t => {
  const {page}=await open(t);await upload(page);
  for(const height of [740,620]){
    await page.setViewportSize({width:1010,height});
    const before=await page.locator('#chat-scroll').evaluate(el=>el.scrollTop);
    const reset=page.getByRole('button',{name:'适应窗口',exact:true});await reset.scrollIntoViewIfNeeded();
    const resetBounds=await reset.boundingBox();assert.ok(resetBounds.y>=0&&resetBounds.y+resetBounds.height<=height);
    await page.locator('.appearance-note').scrollIntoViewIfNeeded();
    const noteBounds=await page.locator('.appearance-note').boundingBox();assert.ok(noteBounds.y>=0&&noteBounds.y+noteBounds.height<=height);
    const panel=await page.locator('#mj-appearance').boundingBox();assert.ok(panel.y>=0&&panel.y+panel.height<=height);
    assert.equal(await page.locator('#chat-scroll').evaluate(el=>el.scrollTop),before);
    assert.equal(await page.locator('.sidebar').evaluate(el=>getComputedStyle(el).overflowY),'auto');
    if(process.env.MEIJU_UI_ARTIFACTS)await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,`appearance-sidebar-${height}.png`)});
  }
});

test('legacy custom migrates dark with its image and scale; existing light/system and explicit background off are preserved', async t => {
  for(const initial of [{base:'custom',expected:'dark',enabled:true},{base:'light',expected:'light',enabled:false},{base:'system',expected:'system',enabled:false},{base:'custom',remembered:'light',expected:'light',enabled:true},{base:'custom',enabled:false,expected:'dark',explicit:true}]){
    const {page}=await open(t);
    await upload(page);await page.locator('#mj-appearance-scale').fill('150');
    await page.evaluate(initial=>{localStorage.setItem('meiju.appearance',initial.base);if(initial.remembered)localStorage.setItem('meiju.appearance.base',initial.remembered);else localStorage.removeItem('meiju.appearance.base');if(initial.explicit)localStorage.setItem('meiju.appearance.background','false');else localStorage.removeItem('meiju.appearance.background');},initial);
    await page.reload();await page.waitForFunction(()=>document.querySelector('.appearance-background img')?.naturalWidth===240);
    assert.equal(await page.locator('html').getAttribute('data-appearance'),initial.expected);
    assert.equal(await page.evaluate(()=>MeijuAppearance.customBackground),initial.enabled);
    assert.equal(await page.evaluate(()=>localStorage.getItem('meiju.appearance.scale')),'1.5');
    await menu(page);assert.equal(await page.locator('#mj-appearance-custom').isChecked(),initial.enabled);
  }
});

test('base and custom background are independent; light/dark remain readable and background off keeps picture/scale', async t => {
  const {page}=await open(t);await choose(page,'light');await upload(page);await page.locator('#mj-appearance-scale').fill('135');
  assert.equal(await theme(page),'light');assert.equal(await page.locator('[data-appearance-choice=light]').getAttribute('aria-pressed'),'true');
  const light=await page.evaluate(()=>({text:getComputedStyle(document.querySelector('.message-content')).color,overlay:getComputedStyle(document.querySelector('.appearance-background'),'::after').backgroundColor}));
  assert.equal(light.text,'rgb(40, 59, 54)');assert.equal(light.overlay,'rgba(247, 246, 242, 0.82)');
  assert.equal(await page.locator('#mj-appearance').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(247, 246, 242)');
  await custom(page,false);assert.equal(await page.locator('.appearance-background').isHidden(),true);
  await custom(page,true);assert.equal(await page.locator('#mj-appearance-scale').inputValue(),'135');
  await choose(page,'dark');assert.equal(await theme(page),'dark');assert.equal(await page.locator('#mj-appearance-custom').isChecked(),true);
  assert.equal(await page.locator('.appearance-background').evaluate(el=>getComputedStyle(el,'::after').backgroundColor),'rgba(8, 14, 12, 0.74)');
  assert.ok(contrast([40,59,54],[202,202,198])>=4.5);assert.ok(contrast([255,255,255],[72,76,74])>=4.5);
  if(process.env.MEIJU_UI_ARTIFACTS){await choose(page,'light');await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,'appearance-light-custom.png')});}
});

test('clicking selected palette with custom enabled reaches pure image: no full-screen color overlay or image effects, persists reload', async t => {
  const {page}=await open(t);await upload(page);
  await page.locator('[data-appearance-choice=dark]').click();
  assert.equal(await page.locator('[data-appearance-choice][aria-pressed=true]').count(),0);
  assert.equal(await page.locator('html').getAttribute('data-appearance'),'none');assert.equal(await theme(page),'image');
  const effects=await page.locator('.appearance-background').evaluate(el=>{const overlay=getComputedStyle(el,'::after'),picture=getComputedStyle(el.firstChild);return {overlay:overlay.display,color:overlay.backgroundColor,filter:picture.filter,opacity:picture.opacity,blend:picture.mixBlendMode,body:getComputedStyle(document.body).backgroundColor};});
  assert.deepEqual(effects,{overlay:'none',color:'rgba(0, 0, 0, 0)',filter:'none',opacity:'1',blend:'normal',body:'rgba(0, 0, 0, 0)'});
  await page.keyboard.press('Escape');
  assert.deepEqual(onePixelRGB(await page.screenshot({clip:{x:1270,y:450,width:1,height:1}})),[108,147,160]);
  await page.reload();await page.waitForFunction(()=>document.querySelector('.appearance-background img')?.naturalWidth===240);assert.equal(await theme(page),'image');
  if(process.env.MEIJU_UI_ARTIFACTS){mkdirSync(process.env.MEIJU_UI_ARTIFACTS,{recursive:true});await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,'appearance-pure-image.png')});}
  await custom(page,false);assert.equal(await theme(page),'dark');await custom(page,true);assert.equal(await theme(page),'dark');
});

test('collapsed action row stays on one line at narrow/short widths, and open menu remains inside viewport', async t => {
  const {page}=await open(t);for(const viewport of [{width:760,height:620},{width:740,height:500},{width:1280,height:900}]){
    await page.setViewportSize(viewport);const boxes=await page.locator('.slot-actions>button').evaluateAll(buttons=>buttons.map(button=>{const r=button.getBoundingClientRect();return {top:r.top,right:r.right,bottom:r.bottom};}));
    assert.equal(new Set(boxes.map(box=>Math.round(box.top))).size,1);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await menu(page);const bounds=await page.locator('#mj-appearance').boundingBox();assert.ok(bounds.x>=0&&bounds.y>=0&&bounds.x+bounds.width<=viewport.width&&bounds.y+bounds.height<=viewport.height);
    await page.keyboard.press('Escape');if(process.env.MEIJU_UI_ARTIFACTS)await page.screenshot({path:join(process.env.MEIJU_UI_ARTIFACTS,`appearance-collapsed-${viewport.width}.png`)});
  }
});
