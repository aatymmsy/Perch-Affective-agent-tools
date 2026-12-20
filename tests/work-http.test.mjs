import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startApp } from '../src/server.mjs';

function tool(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}
const invoke = (...tool_calls) => ({ message: { tool_calls, reasoning_content: 'provider-internal-only' }, finish: 'tool_calls', usage: {} });
const reply = content => ({ message: { content, reasoning: 'provider-internal-only' }, finish: 'stop', usage: {} });

async function setup(t, model) {
  const root = mkdtempSync(join(tmpdir(), 'perch-work-http-'));
  const app = await startApp({ root, port: 0, callModel: model });
  t.after(async () => { await app.close(); rmSync(root, { force: true, recursive: true }); });
  const html = await (await fetch(app.url)).text();
  const headers = { 'X-Agent-Token': html.match(/name="agent-token" content="([^"]+)"/)[1] };
  const api = (path, value) => fetch(app.url + '/api' + path, {
    headers, ...(value === undefined ? {} : { method: 'POST', body: JSON.stringify(value) }),
  });
  const state = async () => (await api('/state')).json();
  const create = async slotId => (await api('/sessions', { slotId: slotId || (await state()).slots[0].id })).json();
  const read = async session => (await api('/sessions/' + session.id)).json();
  const run = (session, body) => api('/sessions/' + session.id + '/run', body);
  const answer = (session, question, value) => api('/questions/' + question.id + '/answer', { sessionId: session.id, answer: value });
  return { app, root, api, state, create, read, run, answer };
}

async function* events(response) {
  assert.equal(response.status, 200);
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) yield JSON.parse(buffer);
}

test('HTTP 工作轮经过真实工具、公开进度、用户提问和交付，模型额度与历史隔离', async t => {
  const calls = [];
  const f = await setup(t, async (profile, key, messages, tools) => {
    calls.push({ profile, messages, tools });
    if (calls.length === 1) return invoke(tool('list', 'files_list', { path: '.' }));
    if (calls.length === 2) return invoke(
      tool('tentative-write', 'files_write', { path: 'must-not-exist.txt', content: '示例' }),
      tool('ask-kind', 'ask_user', { question: '交付格式需要哪一种？', choices: ['Markdown', 'TXT'] }),
    );
    return reply('按 Markdown 格式给出结果。');
  });
  assert.equal((await f.state()).config.workMaxTokens, 32768);
  assert.equal((await f.api('/config', { workMaxTokens: 65536 })).status, 200);
  assert.equal((await f.api('/config', { workMaxTokens: 255 })).status, 400);
  const session = await f.create(), other = await f.create();
  assert.equal((await f.run(session, { text: '测试', work: 'true' })).status, 400);
  const seen = [];
  let question;
  for await (const event of events(await f.run(session, { text: '整理项目工作目录', work: true }))) {
    seen.push(event);
    if (event.type !== 'question') continue;
    question = event.question;
    assert.equal((await f.read(session)).pendingQuestion.id, question.id);
    assert.equal((await f.answer(other, question, '越界回答')).status, 409);
    assert.equal((await f.answer(session, question, ' ')).status, 400);
    assert.equal(existsSync(join(f.root, 'files', 'must-not-exist.txt')), false);
    assert.equal((await f.answer(session, question, 'Markdown')).status, 200);
  }
  assert.equal(seen.at(-1).type, 'done');
  assert.ok(question);
  assert.equal((await f.answer(session, question, null)).status, 409);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.profile.maxTokens === 65536 && call.tools.some(row => row.function.name === 'ask_user')));
  assert.ok(calls[0].messages.some(row => row.role === 'system' && /实际工作任务/.test(row.content)));
  assert.equal(calls[2].messages.find(row => row.tool_call_id === 'ask-kind').role, 'tool');
  assert.equal(JSON.parse(calls[2].messages.find(row => row.tool_call_id === 'ask-kind').content).answer, 'Markdown');
  assert.ok(!calls[2].messages.some(row => row.role === 'work_progress' || row.workId));
  assert.doesNotMatch(JSON.stringify(seen), /provider-internal-only/);
  const milestones = seen.filter(event => event.type === 'work_progress' && event.progress.phase === 'round');
  assert.equal(milestones.length, 2);
  assert.ok(milestones.every(event => event.progress.state === 'completed'));
  const saved = await f.read(session);
  assert.equal(saved.pendingQuestion, null);
  assert.equal(saved.messages[0].workStage, 'start');
  assert.ok(saved.messages.some(row => row.role === 'tool' && row.workStage === 'detail'));
  assert.equal(saved.messages.at(-1).workStage, 'final');
  assert.equal(new Set(saved.workEvents.map(event => event.workId)).size, 1);
  assert.doesNotMatch(JSON.stringify(saved.messages), /provider-internal-only/);
  assert.equal(existsSync(join(f.root, 'files', 'must-not-exist.txt')), false);
  const ordinary = [];
  for await (const event of events(await f.run(session, { text: '回到普通聊天', work: false }))) ordinary.push(event);
  assert.equal(calls.at(-1).profile.maxTokens, 8192);
  assert.ok(!calls.at(-1).tools.some(row => row.function.name === 'ask_user'));
  assert.ok(!ordinary.some(event => event.type === 'work_progress'));
});

test('停止等待中的提问会使回答失效，保留工作进度并退出本轮', async t => {
  let calls = 0;
  const f = await setup(t, async () => { calls++; return invoke(tool('pending', 'ask_user', { question: '输出要用哪种格式？' })); });
  const session = await f.create();
  let question, last;
  for await (const event of events(await f.run(session, { text: '处理报告', work: true }))) {
    last = event;
    if (event.type === 'question') {
      question = event.question;
      assert.equal((await f.api('/sessions/' + session.id + '/stop', {})).status, 200);
    }
  }
  assert.equal(last.type, 'error');
  assert.equal(calls, 1);
  assert.equal((await f.answer(session, question, null)).status, 409);
  const saved = await f.read(session);
  assert.equal(saved.pendingQuestion, null);
  assert.equal(saved.workEvents.at(-1).state, 'cancelled');
});
