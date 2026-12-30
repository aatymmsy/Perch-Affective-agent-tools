import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const playwright = require(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const publicRoot = new URL('../public/', import.meta.url);
const files = ['/style.css', '/reading-style.css', '/dialogue-reading.js'];
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/reading-style.css"><style>body{display:block;height:auto;overflow:auto}#messages{max-width:900px}</style><div id="messages"></div><script src="/dialogue-reading.js"></script><script>window.fixture={};function show(text,role='assistant'){const row=document.createElement('article');row.className='message '+role;const content=document.createElement('div');content.className='message-content';content.textContent=text;row.append(content);document.getElementById('messages').replaceChildren(row);MeijuDialogueReading.format(content);return content;}</script>`;
let server, browser, origin;
test.before(async () => {
  server = createServer((req, res) => {
    if (files.includes(req.url)) { res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css;charset=utf-8' : 'text/javascript;charset=utf-8'); res.end(readFileSync(new URL(req.url.slice(1), publicRoot), 'utf8')); }
    else { res.setHeader('Content-Type', 'text/html;charset=utf-8'); res.end(html); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  browser = await playwright.chromium.launch({ headless: true });
});
test.after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); });
async function open(t) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } }); t.after(() => context.close());
  const page = await context.newPage(), errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin); await page.waitForFunction(() => !!window.MeijuDialogueReading); t.after(() => assert.deepEqual(errors, [])); return page;
}

test('全角/半角括号及混合嵌套灰显，其余正文稍粗；引号和人物名不再另作层次', async t => {
  const page = await open(t), text = '【小雨】\n（她点点头（轻声说））“好。”\n(她把书放下(又看向窗边))\n小雨：「我们去窗边吧。」\r\n旁白：窗外的雨渐渐停了。\n（动作 (嵌套) 继续）\n*原始星号*';
  await page.evaluate(text => show(text), text);
  assert.equal(await page.locator('.message-content').textContent(), text);
  assert.deepEqual(await page.locator('.mj-reading-parenthetical').allTextContents(), ['（她点点头（轻声说））', '(她把书放下(又看向窗边))', '（动作 (嵌套) 继续）', '原始星号']);
  assert.equal(await page.locator('.mj-reading-dialogue,.mj-reading-speaker,.mj-reading-action,.mj-reading-narration').count(), 0);
  const styles = await page.locator('.message-content').evaluate(content => {
    const style = selector => { const value = getComputedStyle(content.querySelector(selector)); return {color:value.color,weight:value.fontWeight}; };
    return {prose:style('.mj-reading-prose'),parenthesis:style('.mj-reading-parenthetical')};
  });
  assert.equal(styles.parenthesis.weight, '400'); assert.equal(styles.prose.weight, '550'); assert.notEqual(styles.prose.color, styles.parenthesis.color);
  for (const viewport of [{width:740,height:500},{width:480,height:800}]) { await page.setViewportSize(viewport); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); }
  if (process.env.MEIJU_UI_ARTIFACTS) { mkdirSync(process.env.MEIJU_UI_ARTIFACTS, { recursive: true }); await page.screenshot({ path: join(process.env.MEIJU_UI_ARTIFACTS, 'desktop-parenthetical-reading.png') }); }
});

test('成对星号只在显示时隐藏，括号与心理描写互相嵌套时保持浅色和原文', async t => {
  const page = await open(t);
  const text = '*……*你好，*她想着（下雨了）*走吧。（低头*有点害羞*）';
  const rendered = await page.evaluate(text => {
    const body = show(text);
    const twice = MeijuDialogueReading.format(body);
    const quiet = [...body.querySelectorAll('.mj-reading-parenthetical')].map(node => node.innerText).join('');
    return {raw:body.textContent, visible:body.innerText, quiet, twice};
  }, text);
  assert.deepEqual(rendered, {raw:text,visible:'……你好，她想着（下雨了）走吧。（低头有点害羞）',
    quiet:'……她想着（下雨了）（低头有点害羞）',twice:false});
});

test('粗体、转义、乘法、行内代码和跨行未闭合的星号不触发心理描写', async t => {
  const page = await open(t);
  const text = '**加粗**\n\\*原样\\*\n2*3*4 与 2 * 3 * 4\n`*行内示例*`\n*未结束\n下一行*';
  await page.evaluate(text => show(text), text);
  assert.equal(await page.locator('.message-content').innerText(), text);
  assert.equal(await page.locator('.mj-reading-parenthetical').count(), 0);
});

test('技术括号也按原样灰显，不匹配/转义括号不吞字；不推断叙事人物或动作', async t => {
  const page = await open(t), text = '工具：files_read\n（单位：公里）\n（公式：E=mc^2）\n(unfinished\n错配（A)B）\n\\(escaped)';
  await page.evaluate(text => show(text), text);
  assert.equal(await page.locator('.message-content').textContent(), text);
  assert.deepEqual(await page.locator('.mj-reading-parenthetical').allTextContents(), ['（单位：公里）', '（公式：E=mc^2）', '(escaped)']);
});

test('原始链接、URL、行内代码、角括号和不等长代码围栏保持原文与正常字重', async t => {
  const page = await open(t), text = '[“链接名（说明）”](https://example.invalid/a(b))\n![*图名*](image.png)\nhttps://example.invalid/a(b)\n`（她招手）“代码”`\n``*动作* `内部反引号` ``\n````js\n小雨：（这仍是代码）\n```\n(仍在四反引号代码块内)\n````\n~~~text\n旁白：（这也是代码）\n~~~\n<位置:窗边>';
  await page.evaluate(text => show(text), text);
  assert.equal(await page.locator('.message-content').textContent(), text);
  assert.equal(await page.locator('.mj-reading-prose,.mj-reading-parenthetical').count(), 0);
});

test('富节点、链接监听和代码保留节点身份，心声/用户/工具完全排除', async t => {
  const page = await open(t);
  const result = await page.evaluate(() => {
    const content = show(''), link = document.createElement('a'), code = document.createElement('code'), strong = document.createElement('strong');
    link.href = '#fixture'; link.textContent = '（链接）'; link.onclick = event => { event.preventDefault(); fixture.clicks = (fixture.clicks || 0) + 1; }; code.textContent = '(code)'; strong.textContent = '“既有加粗（旁白）”';
    content.append('“正文”（她点头）\n', link, '\n', code, '\n', strong);
    const raw = content.textContent; MeijuDialogueReading.format(content); link.click();
    const output = {same:link.parentNode===content&&code.parentNode===content&&strong.parentNode===content,raw,text:content.textContent,clicks:fixture.clicks,link:link.innerHTML,code:code.innerHTML};
    output.excluded = [];
    for (const role of ['user', 'tool']) { const body = show('(原文)*示例*', role); output.excluded.push({text:body.textContent,marked:!!body.querySelector('[class^="mj-reading-"]')}); }
    for (const type of ['character-heart', 'chat-code']) { const parent = document.createElement('div'), body = document.createElement('div'); parent.className = type; body.textContent = '(原文)*示例*'; parent.append(body); document.body.append(parent); MeijuDialogueReading.format(body); output.excluded.push({text:body.textContent,marked:!!body.querySelector('[class^="mj-reading-"]')}); }
    return output;
  });
  assert.equal(result.same, true); assert.equal(result.text, result.raw); assert.equal(result.clicks, 1); assert.equal(result.link, '（链接）'); assert.equal(result.code, '(code)');
  for (const item of result.excluded) assert.deepEqual(item, {text:'(原文)*示例*',marked:false});
});

test('幂等格式化保留节点与原文；字面HTML不会进入DOM或执行', async t => {
  const page = await open(t);
  const result = await page.evaluate(() => {
    const raw = '“原文”（旁白）\n<img src=x onerror="fixture.executed=true">', content = show(raw), nodes = [...content.querySelectorAll('[class^="mj-reading-"]')];
    return {raw,text:content.textContent,again:MeijuDialogueReading.format(content),same:nodes.every(node=>node.isConnected),count:nodes.length,after:content.querySelectorAll('[class^="mj-reading-"]').length,unsafe:content.querySelectorAll('img,script').length,executed:!!fixture.executed};
  });
  assert.equal(result.text, result.raw); assert.equal(result.again, false); assert.equal(result.same, true); assert.equal(result.count, result.after); assert.equal(result.unsafe, 0); assert.equal(result.executed, false);
});
