import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// Isolated public UI with a local streaming API; no user store or model is loaded.
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const fixtures = new Map(), publicRoot = new URL('../public/', import.meta.url);
let server, browser, origin, sequence = 0;
const message = (role, messageId, content, extra = {}) => ({ role, messageId, content, ...extra });
const progress = (round, phase, text, extra = {}) => ({ id: `p-${round}-${phase}`, sessionId: 's1', workId: 'w1', round, phase, state: 'completed', text, startMessageId: 'u-work', createdAt: 1, ...extra });
const question = () => ({ id: 'q1', sessionId: 's1', workId: 'w1', text: '这份报告主要给谁阅读？', choices: ['项目负责人', '开发同事'], status: 'pending', createdAt: 1 });

test.before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://fixture').pathname;
    if (path.startsWith('/api/')) {
      const id = /(?:^|; )fixture=([^;]+)/.exec(req.headers.cookie || '')?.[1], fixture = fixtures.get(id);
      if (!fixture) { res.writeHead(404).end(); return; }
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined, apiPath = path.slice(4);
      fixture.calls.push({ path: apiPath, body });
      const json = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      const s = fixture.session;
      if (apiPath === '/state') return json({ config: fixture.config, slots: [{ id: 'slot1', name: '测试空间', diaryCount: 0 }], sessions: [{ id: s.id, slotId: s.slotId, title: s.title, createdAt: 1, status: s.status, closed: s.closed }], sync: { enabled: false, devices: [], conflicts: [] } });
      if (apiPath === '/sessions/s1') return json(s);
      if (apiPath === '/providers') return json([{ id: 'custom', name: '自定义', baseURL: 'http://fixture.invalid/v1' }]);
      if (apiPath === '/config') { Object.assign(fixture.config, body); return json({ ok: true }); }
      if (apiPath === '/sessions/s1/run') {
        fixture.stream = res; s.status = 'running';
        if (!body.variant && !body.retry) s.messages.push(message('user', 'u-work', body.text || '让模型先说话', { workId: 'w1', workStage: 'start' }));
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
        res.write(JSON.stringify({ type: 'status', text: '正在开始…' }) + '\n'); return;
      }
      if (apiPath === '/questions/q1/answer') {
        if (fixture.answerFailure) return json({ error: fixture.answerFailure === 409 ? '问题已经过期' : '暂时无法提交，请重试' }, fixture.answerFailure);
        s.pendingQuestion = null; return json({ ok: true });
      }
      return json({ error: `Unexpected fixture request ${apiPath}` }, 404);
    }
    if (!/^\/[\w.-]*$/.test(path)) return res.writeHead(404).end();
    try {
      const file = path === '/' ? 'index.html' : path.slice(1);
      res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript;charset=utf-8' : file.endsWith('.css') ? 'text/css;charset=utf-8' : 'text/html;charset=utf-8');
      res.end(readFileSync(new URL(file, publicRoot)));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true });
});
test.after(async () => { await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

async function open(t, options = {}) {
  const id = String(++sequence), context = await browser.newContext({ viewport: options.viewport || { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'fixture', value: id, url: origin }]);
  const page = await context.newPage(), errors = [];
  const fixture = { calls: [], config: { provider: 'custom', baseURL: 'http://fixture.invalid/v1', model: 'fixture-model', workspace: 'C:\\fixture', permissions: 'ask', maxTokens: 4096, maxContextChars: 100000, historyChars: 24000, timeoutMs: 60000, temperature: null, tokenParameter: 'max_tokens', extraBody: {} }, session: { id: 's1', slotId: 'slot1', title: '离线工作测试', profile: { model: '测试模型' }, personaVersion: 2, personaKey: '测试', prefixHash: 'fixture-only', chatRevision: '1', status: 'idle', closed: false, artifacts: [], approvals: [], pendingQuestion: null, workEvents: [], usage: { measured: 0, requests: 0 }, messages: [message('user', 'u0', '你好'), message('assistant', 'a0', '（她点头）“你好。”')] } };
  fixtures.set(id, fixture); options.prepare?.(fixture);
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { fixture.stream?.destroy(); fixtures.delete(id); await context.close(); assert.deepEqual(errors, []); });
  fixture.emit = event => {
    if (event.type === 'work_progress') fixture.session.workEvents.push(event.progress);
    if (event.type === 'question') fixture.session.pendingQuestion = event.question;
    if (event.type === 'message') fixture.session.messages.push({ ...event.message, workId: event.workId, workStage: event.workStage });
    fixture.stream.write(JSON.stringify(event) + '\n');
  };
  fixture.finish = () => { fixture.session.status = 'idle'; fixture.session.pendingQuestion = null; fixture.stream.end(JSON.stringify({ type: 'done', workId: 'w1', messageId: 'a-final' }) + '\n'); fixture.stream = null; };
  await page.goto(origin); await page.locator('[data-message-id="a0"]').waitFor();
  return { page, fixture };
}
async function start(page, fixture, mode = 'work') {
  await page.locator('#run-mode').selectOption(mode); await page.locator('#chat-input').fill('请检查虚构项目并给出结论'); await page.locator('#send').click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '正在开始…');
  assert.equal(Boolean(fixture.stream), true);
}
async function screenshot(page, name) {
  if (!process.env.MEIJU_UI_ARTIFACTS) return;
  mkdirSync(process.env.MEIJU_UI_ARTIFACTS, { recursive: true }); await page.screenshot({ path: join(process.env.MEIJU_UI_ARTIFACTS, name + '.png') });
}

test('显式工作发送、逐轮公开进度、工具默认折叠，最终工作过程可恢复', async t => {
  const { page, fixture } = await open(t); await start(page, fixture);
  assert.equal(await page.locator('#header-new-session').isDisabled(), true);
  assert.equal(fixture.calls.find(call => call.path.endsWith('/run')).body.work, true);
  assert.equal(await page.locator('#run-mode').isDisabled(), true);
  fixture.emit({ type: 'work_progress', progress: progress(1, 'start', '开始核对项目入口。') });
  fixture.emit({ type: 'work_progress', progress: progress(1, 'tool', '准备调用 read_file（仅工具回执）') });
  fixture.emit({ type: 'message', workId: 'w1', workStage: 'detail', message: { role: 'assistant', content: '先查看入口文件。', tool_calls: [{ id: 'call1', type: 'function', function: { name: 'read_file', arguments: '{"path":"fixture.js"}' } }] } });
  fixture.emit({ type: 'message', workId: 'w1', workStage: 'detail', message: { role: 'tool', content: '仅用于测试的工具结果', tool_call_id: 'call1' } });
  fixture.emit({ type: 'work_progress', progress: progress(1, 'tool_result', 'read_file 已返回（仅工具回执）') });
  fixture.emit({ type: 'work_progress', progress: progress(1, 'round', '已查看入口文件，接下来核对调用关系。') });
  await page.locator('.work-progress .work-event').filter({ hasText: '已查看入口文件' }).waitFor();
  assert.equal(await page.locator('.work-progress .work-event').count(), 2);
  assert.doesNotMatch(await page.locator('.work-events').textContent(), /仅工具回执/);
  assert.equal(await page.locator('.work-records').evaluate(node => node.open), false);
  await page.locator('.work-records>summary').click(); assert.equal(await page.locator('.tool-detail[open]').count(), 0);
  await screenshot(page, 'pc-work-running-1280');
  fixture.emit({ type: 'message', workId: 'w1', workStage: 'final', message: message('assistant', 'a-final', '检查完成：入口和调用关系一致。\n下一步可以补充边界测试。') });
  fixture.emit({ type: 'work_progress', progress: progress(2, 'complete', '检查完成。', { finalMessageId: 'a-final' }) }); fixture.finish();
  await page.locator('#send:not(:disabled)').waitFor();
  assert.equal(await page.locator('#header-new-session').isEnabled(), true);
  assert.equal(await page.locator('.work-progress').count(), 0);
  const process = page.locator('[data-message-id="a-final"]>.work-process');
  assert.equal(await process.count(), 1); assert.equal(await process.evaluate(node => node.open), false);
  await process.locator(':scope>summary').click(); assert.match(await process.textContent(), /已查看入口文件/);
  await screenshot(page, 'pc-work-completed-1280');
  await page.reload(); await page.locator('[data-message-id="a-final"]>.work-process').waitFor();
  assert.equal(await page.locator('.work-process[open]').count(), 0);
  assert.equal(await page.locator('.work-process .work-event').count(), 3);
  assert.equal(await page.locator('#messages>.message.assistant').count(), 2);
});

test('重试工作并补充问题不动主草稿与附件，回答后同一流继续并完成', async t => {
  const { page, fixture } = await open(t, { prepare({ session }) {
    session.status = 'interrupted';
    session.pendingWork = { id: 'w1' };
    session.messages.push(message('user', 'u-work', '检查项目', { workId: 'w1', workStage: 'start' }));
  } });
  await page.locator('#run-mode').selectOption('work');
  await page.locator('#chat-input').fill('下一条尚未发送的草稿');
  const image = await page.evaluate(() => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; return canvas.toDataURL('image/png').split(',')[1]; });
  await page.locator('#image-file').setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
  await page.locator('#image-preview img').waitFor(); await page.locator('#retry').click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '正在开始…');
  fixture.emit({ type: 'work_progress', progress: progress(1, 'round', '项目结构已核对，等待确认报告读者。') });
  fixture.emit({ type: 'question', question: question() }); await page.locator('#question-answer').waitFor();
  await page.locator('.question-choices button').filter({ hasText: '开发同事' }).click();
  assert.equal(await page.locator('#question-answer').inputValue(), '开发同事');
  await page.locator('.question-actions .primary').click(); await page.locator('#question-panel').waitFor({ state: 'hidden' });
  assert.deepEqual(fixture.calls.find(call => call.path.includes('/questions/')).body, { sessionId: 's1', answer: '开发同事' });
  assert.equal(await page.locator('#chat-input').inputValue(), '下一条尚未发送的草稿');
  assert.equal(await page.locator('#image-preview img').count(), 1);
  fixture.emit({ type: 'question_result', id: 'q1', status: 'answered' });
  fixture.emit({ type: 'message', workId: 'w1', workStage: 'final', message: message('assistant', 'a-final', '给开发同事的检查结果已整理。') }); fixture.finish();
  await page.locator('#send:not(:disabled)').waitFor(); assert.equal(await page.locator('#chat-input').inputValue(), '下一条尚未发送的草稿');
  assert.equal(await page.locator('#image-preview img').count(), 1);
  assert.equal(fixture.calls.filter(call => call.path.endsWith('/run')).length, 1);
});

test('窄屏恢复待答问题，提交失败保留回答，跳过用 null 且不启动新 run', async t => {
  const { page, fixture } = await open(t, { viewport: { width: 760, height: 900 }, prepare(f) { f.session.status = 'running'; f.session.pendingQuestion = question(); f.session.messages.push(message('user', 'u-work', '请检查项目', { workId: 'w1', workStage: 'start' })); f.session.workEvents = [progress(1, 'round', '已核对入口，等待你补充读者。')]; } });
  await page.locator('#question-answer').fill('团队内部'); await page.locator('#chat-input').fill('下一条草稿'); fixture.answerFailure = 500;
  await page.locator('#question-answer').focus();
  const beforePoll = fixture.calls.filter(call => call.path === '/sessions/s1').length;
  await page.waitForFunction(() => document.querySelector('#question-answer') === document.activeElement);
  await new Promise(resolve => setTimeout(resolve, 2700));
  assert.ok(fixture.calls.filter(call => call.path === '/sessions/s1').length > beforePoll);
  assert.equal(await page.locator('#question-answer').inputValue(), '团队内部');
  assert.equal(await page.locator('#question-answer').evaluate(node => node === document.activeElement), true);
  await page.locator('.question-actions .primary').click(); await page.locator('#question-error').filter({ hasText: '暂时无法提交' }).waitFor();
  assert.equal(await page.locator('#question-answer').inputValue(), '团队内部'); assert.equal(await page.locator('#chat-input').inputValue(), '下一条草稿');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await screenshot(page, 'pc-work-question-760');
  fixture.answerFailure = null; await page.getByRole('button', { name: '跳过，继续', exact: true }).click(); await page.locator('#question-panel').waitFor({ state: 'hidden' });
  assert.deepEqual(fixture.calls.filter(call => call.path.includes('/questions/')).at(-1).body, { sessionId: 's1', answer: null });
  assert.equal(fixture.calls.filter(call => call.path.endsWith('/run')).length, 0);
});

test('过期问题刷新隐藏卡片而保留草稿；工作参数默认值可单独保存', async t => {
  const { page, fixture } = await open(t, { prepare(f) { f.session.pendingQuestion = question(); } });
  await page.locator('#chat-input').fill('保留的草稿'); fixture.answerFailure = 409; fixture.session.pendingQuestion = null;
  await page.getByRole('button', { name: '跳过，继续', exact: true }).click(); await page.locator('#toast').filter({ hasText: '问题已经过期' }).waitFor();
  assert.equal(await page.locator('#question-panel').isHidden(), true); assert.equal(await page.locator('#chat-input').inputValue(), '保留的草稿');
  await page.click('#sidebar-toggle');
  await page.locator('#settings-button').click(); await page.locator('#settings-dialog[open]').waitFor();
  assert.equal(await page.locator('[name="workMaxTokens"]').inputValue(), '32768'); assert.equal(await page.locator('[name="maxTokens"]').inputValue(), '4096');
  await page.locator('[name="workMaxTokens"]').fill('49152'); await page.getByRole('button', { name: '保存配置', exact: true }).click();
  await page.locator('#settings-dialog').waitFor({ state: 'hidden' });
  const payload = fixture.calls.find(call => call.path === '/config').body; assert.equal(payload.workMaxTokens, 49152); assert.equal(payload.maxTokens, 4096);
});

test('自动模式不发 work 字段，普通工具记录保持默认折叠', async t => {
  const { page, fixture } = await open(t); await start(page, fixture, 'auto');
  assert.equal(Object.hasOwn(fixture.calls.find(call => call.path.endsWith('/run')).body, 'work'), false);
  fixture.emit({ type: 'message', message: { role: 'assistant', content: '普通回答', tool_calls: [{ function: { name: 'read_file', arguments: '{}' } }] } });
  await page.locator('#messages>.message.assistant .tool-detail').waitFor();
  assert.equal(await page.locator('.tool-detail[open]').count(), 0); fixture.finish();
});
