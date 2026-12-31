import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const publicRoot = new URL('../public/', import.meta.url), sceneRoot = new URL('../public/scenes/qiju/', import.meta.url);
let server, browser, origin;
test.before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture').pathname;
    const scene = path.startsWith('/scenes/qiju/'), name = scene ? path.slice('/scenes/qiju/'.length) : path === '/' ? 'index.html' : path.slice(1);
    if (!/^[\w.-]+$/.test(name)) { res.writeHead(404); res.end(); return; }
    try {
      const type = ({ js: 'text/javascript', css: 'text/css', html: 'text/html', webp: 'image/webp', png: 'image/png' })[name.split('.').at(-1)] || 'application/octet-stream';
      res.setHeader('Content-Type', type); res.end(readFileSync(new URL(name, scene ? sceneRoot : publicRoot)));
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true });
});
test.after(async () => { await browser?.close(); await new Promise(resolve => server.close(resolve)); });
async function open(t, { realFrame = false, phoneSlot = 1, available = true, viewport = { width: 1440, height: 1000 }, preference, status = 'idle' } = {}) {
  const context = await browser.newContext({ viewport }); t.after(() => context.close());
  await context.addInitScript(preference => {
    if (window !== window.top) return;
    localStorage.setItem('meiju-slot', 'slot-one');
    if (preference) localStorage.setItem('meiju-qiju-scene-v1:slot-one', JSON.stringify(preference));
  }, preference);
  const page = await context.newPage(), errors = [], calls = [];
  page.on('pageerror', error => errors.push(error.message)); t.after(() => assert.deepEqual(errors, []));
  const usage = { requests: 0, measured: 0 };
  const makeSession = (id, slotId) => ({ id, slotId, title: '窗边的下午', profile: { model: '离线测试模型' }, personaVersion: 2, personaKey: '小雨', prefixHash: 'fixture-prefix', chatRevision: '1', status, closed: false, artifacts: [], approvals: [], usage, messages: [{ role: 'user', messageId: 'u1', content: '今天想聊什么？' }, { role: 'assistant', messageId: 'a1', content: '【小雨】\n（她轻轻合上书）“我们到院子里坐一会儿吧。”' }] });
  const sessions = { s1: makeSession('s1', 'slot-one'), s2: makeSession('s2', 'slot-two') };
  const harness = { calls, sessions, frameReady: true, defer: false };
  if (!realFrame) await page.route('**/scenes/qiju/index.html', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><style>body{background:#edf0e7}</style><script>window.selected=null;window.addEventListener('message',e=>{if(e.source===parent&&e.data.type==='meiju-scene-select')selected=e.data});${harness.frameReady ? "parent.postMessage({type:'meiju-scene-ready'},'*');" : ''}</script>` }));
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname.slice(4), body = request.postDataJSON(); calls.push({ path, body });
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/state') return json({ scene: { available }, config: { permissions: 'ask' }, slots: [{ id: 'slot-one', phoneSlot, name: '小雨 · 槽位1', diaryCount: 0 }, { id: 'slot-two', phoneSlot: 2, name: '另一空间', diaryCount: 0 }], sessions: Object.values(sessions).map(s => ({ id: s.id, slotId: s.slotId, title: s.title, createdAt: 1, status: s.status, closed: s.closed })), sync: { enabled: false, devices: [], conflicts: [] } });
    const match = path.match(/^\/sessions\/(s[12])(?:\/(run))?$/);
    if (match && !match[2]) return json(sessions[match[1]]);
    if (match?.[2]) {
      if (harness.defer) await new Promise(resolve => { harness.resolve = resolve; });
      const selected = sessions[match[1]]; selected.status = 'idle'; selected.chatRevision = String(Number(selected.chatRevision) + 1);
      if (body.diary) selected.closed = true;
      else if (body.variant?.action === 'edit') selected.messages[0].content = body.text;
      else if (!body.variant) selected.messages.push({ role: 'user', messageId: 'u' + selected.chatRevision, content: body.text || '继续聊聊' }, { role: 'assistant', messageId: 'a' + selected.chatRevision, content: '“好，我们接着聊。”' });
      return route.fulfill({ contentType: 'application/x-ndjson', body: JSON.stringify({ type: 'done' }) + '\n' });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Unexpected fixture request: ' + path }) });
  });
  await page.goto(origin); await page.locator('[data-message-id="a1"]').waitFor();
  return { page, harness };
}
const sceneMode = page => page.locator('[data-chat-mode="scene"]');
async function choose(page, place = 'studio', period = 'night') {
  await sceneMode(page).click(); await page.locator('#scene-place').selectOption(place); await page.locator(`[data-scene-period="${period}"]`).click();
}
async function idle(page) { await page.waitForFunction(() => !busy && !startingRun && !messageOperation); }
async function shot(page, name) {
  if (!process.env.MEIJU_UI_ARTIFACTS) return;
  mkdirSync(process.env.MEIJU_UI_ARTIFACTS, { recursive: true }); await page.screenshot({ path: join(process.env.MEIJU_UI_ARTIFACTS, name + '.png') });
}

test('PC真实家园与聊天并排，收起释放画布；窄窗口改弹窗并保留当前会话和草稿', async t => {
  const { page, harness } = await open(t, { realFrame: true });
  await page.locator('#chat-input').fill('还没发出的草稿'); await choose(page, 'pond', 'day');
  await page.locator('#scene-stage .scene-frame-overlay').waitFor({ state: 'hidden', timeout: 30000 });
  const frame = page.frames().find(frame => frame.url().endsWith('/scenes/qiju/index.html'));
  await frame.waitForFunction(() => MeijuQijuScene.snapshot().outdoor === 'pond');
  assert.ok((await frame.evaluate(() => MeijuQijuScene.snapshot())).triangles > 10000);
  const chat = await page.locator('.conversation-column').boundingBox(), scene = await page.locator('#scene-aside').boundingBox();
  assert.ok(chat.x + chat.width <= scene.x + 1 && chat.width > 500 && scene.width >= 300);
  assert.equal(await page.locator('#scene-stage iframe').getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await page.locator('#chat-input').inputValue(), '还没发出的草稿');
  assert.equal(harness.calls.some(call => call.path === '/sessions'), false);
  await shot(page, 'pc-scene-wide');
  await page.locator('#scene-collapse').click(); assert.equal(await page.locator('.scene-frame').count(), 0);
  assert.equal(await page.locator('#scene-thumbnail').isVisible(), true);
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.locator('#scene-toggle').click(); await page.locator('#scene-dialog .scene-frame-overlay').waitFor({ state: 'hidden', timeout: 30000 });
  assert.equal(await page.locator('#scene-dialog').evaluate(dialog => dialog.open), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const dialog = page.locator('#scene-dialog'), dialogFrame = dialog.frameLocator('iframe');
  const places = dialog.getByLabel('所在空间');
  assert.equal(await places.locator('option').count(), 48);
  await places.selectOption('kitchen');
  await dialogFrame.locator('html[data-meiju-place="kitchen"]').waitFor();
  assert.equal(await dialogFrame.locator('canvas').evaluate(() => MeijuQijuScene.snapshot().room), 'kitchen');
  await dialog.getByRole('button', { name: '回到总览' }).click();
  await dialogFrame.locator('html[data-meiju-place="overview"]').waitFor();
  assert.equal(await dialogFrame.locator('canvas').evaluate(() => MeijuQijuScene.snapshot().view), 'overview');
  assert.equal(await page.locator('#scene-place').inputValue(), 'overview');
  assert.equal(await page.locator('#chat-input').inputValue(), '还没发出的草稿');
  await shot(page, 'pc-scene-dialog');
  await dialogFrame.locator('canvas').click();
  await page.keyboard.press('Escape'); await page.locator('#scene-dialog').waitFor({ state: 'hidden' });
  await page.locator('.scene-frame').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.scene-frame').count(), 0);
  assert.equal(await page.locator('#scene-toggle').evaluate(button => button === document.activeElement), true);
  await shot(page, 'pc-scene-compact');
});

test('普通发送、空输入续写、编辑与重新输出按当前选择传scene，结束日记不带scene', async t => {
  const { page, harness } = await open(t); await choose(page, 'studio', 'night');
  await page.locator('#chat-input').fill('我们接着聊'); await page.locator('#send').click(); await idle(page);
  assert.equal(await page.locator('#first-speak').isDisabled(), true);
  await page.locator('#send').click(); await idle(page);
  await page.locator('[data-message-id="a1"] [data-message-action="regenerate"]').click(); await idle(page);
  await page.locator('[data-message-id="u1"] [data-message-action="edit"]').click();
  await page.locator('#message-edit-input').fill('改成看一会儿画'); await page.getByRole('button', { name: '保存并重新生成', exact: true }).click(); await idle(page);
  const runs = harness.calls.filter(call => call.path.endsWith('/run'));
  assert.equal(runs.length, 4); for (const call of runs) assert.deepEqual(call.body.scene, { place: 'studio', period: 'night' });
  assert.equal(runs[0].body.text, '我们接着聊'); assert.equal(runs[1].body.firstSpeak, false); assert.equal(runs[1].body.text, '');
  assert.equal(runs[2].body.variant.action, 'regenerate'); assert.equal(runs[3].body.variant.action, 'edit');
  await page.locator('#finish-session').click(); await idle(page);
  const diary = harness.calls.filter(call => call.path.endsWith('/run')).at(-1).body;
  assert.equal(diary.diary, true); assert.equal(Object.hasOwn(diary, 'scene'), false);
});

test('槽位隔离、显式退出、重新载入与附件草稿保留；忙碌时锁住下一轮选择', async t => {
  const { page, harness } = await open(t); await choose(page, 'living', 'night');
  await page.locator('#chat-input').fill('保留草稿');
  const data = await page.evaluate(() => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; return canvas.toDataURL('image/png'); });
  const png = Buffer.from(data.split(',')[1], 'base64');
  await page.locator('#image-file').setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer: png }); await page.locator('#image-preview img').waitFor();
  await page.locator('[data-chat-mode="chat"]').click(); assert.equal(await page.locator('.scene-frame').count(), 0);
  assert.equal(await page.locator('#chat-input').inputValue(), '保留草稿'); assert.equal(await page.locator('#image-preview img').count(), 1);
  await sceneMode(page).click();
  await page.click('#sidebar-toggle');
  await page.locator('#slot-select').selectOption('slot-two'); await page.locator('#chat-mode-controls').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.scene-frame').count(), 0);
  await page.locator('#send').click(); await idle(page);
  assert.equal(Object.hasOwn(harness.calls.filter(call => call.path.endsWith('/run')).at(-1).body, 'scene'), false);
  await page.locator('#slot-select').selectOption('slot-one'); await page.locator('#scene-selection').waitFor();
  assert.equal(await page.locator('#scene-place').inputValue(), 'living');
  assert.equal(await page.locator('[data-scene-period="night"]').getAttribute('aria-pressed'), 'true');
  await page.reload(); await page.locator('#scene-selection').waitFor(); assert.equal(await page.locator('#scene-place').inputValue(), 'living');
  harness.defer = true; await page.locator('#chat-input').fill('这一轮保持地点'); await page.locator('#send').click();
  await page.waitForFunction(() => busy); assert.equal(await sceneMode(page).isDisabled(), true); assert.equal(await page.locator('#scene-place').isDisabled(), true);
  harness.resolve(); await idle(page);
});

test('重试遵循当前选择，非槽位1或资源不可用时不显示也不发送场景', async t => {
  const { page, harness } = await open(t, { status: 'error' }); await choose(page, 'pond', 'night');
  await page.locator('#retry').click(); await idle(page);
  assert.deepEqual(harness.calls.filter(call => call.path.endsWith('/run')).at(-1).body.scene, { place: 'pond', period: 'night' });
  for (const options of [{ phoneSlot: 2 }, { phoneSlot: '1' }, { available: false }]) {
    const { page, harness } = await open(t, { ...options, preference: { mode: 'scene', place: 'pond', period: 'night' } });
    assert.equal(await page.locator('#chat-mode-controls').isVisible(), false); assert.equal(await page.locator('.scene-frame').count(), 0);
    await page.locator('#chat-input').fill('普通交流'); await page.locator('#send').click(); await idle(page);
    assert.equal(Object.hasOwn(harness.calls.filter(call => call.path.endsWith('/run')).at(-1).body, 'scene'), false);
  }
});

test('忽略其它窗口的ready/error，真实子页失败后静帧可用且聊天仍能发送', async t => {
  const { page, harness } = await open(t); await choose(page, 'garden', 'day');
  await page.locator('#scene-stage .scene-frame-overlay').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.postMessage({ type: 'meiju-scene-error' }, '*')); await page.waitForTimeout(50);
  assert.equal(await page.locator('.scene-frame').count(), 1);
  const frame = page.frames().find(frame => frame.url().endsWith('/scenes/qiju/index.html'));
  await frame.evaluate(() => parent.postMessage({ type: 'meiju-scene-error' }, '*'));
  await page.locator('.scene-frame-retry').waitFor(); assert.equal(await page.locator('.scene-frame').count(), 0);
  assert.equal(await page.locator('.scene-still').isVisible(), true); assert.equal(await page.locator('#send').isDisabled(), false);
  await page.locator('#chat-input').fill('继续在庭院聊'); await page.locator('#send').click(); await idle(page);
  assert.deepEqual(harness.calls.filter(call => call.path.endsWith('/run')).at(-1).body.scene, { place: 'garden', period: 'day' });
  await page.locator('.scene-frame-retry').click(); await page.locator('#scene-stage .scene-frame-overlay').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.scene-frame').count(), 1);
});
