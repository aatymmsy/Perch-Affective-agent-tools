import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Agent, DIARY_REQUEST } from '../src/agent.mjs';
import { createSession } from '../src/prompts.mjs';
import { TOOLS } from '../src/tools.mjs';
import { actionableWork, prepareWork } from '../src/work-mode.mjs';

const reply = (content = '虚构任务结果', finish = 'stop') => ({ message: { content }, finish, usage: { input: 10, output: 5 } });
const calls = (...entries) => ({ message: { content: null, reasoning_content: 'hidden fixture reasoning', tool_calls: entries.map(([name, args], i) =>
  ({ id: 'tool-' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }, finish: 'tool_calls', usage: { input: 10, output: 5 } });
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t, policy = {}) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-work-mode-')), store = new Store(root), slot = store.createSlot('虚构角色');
  const profile = { model: 'fixture', baseURL: 'https://fixture.invalid/v1', maxTokens: 8192, tokenParameter: 'max_completion_tokens', temperature: null,
    timeoutMs: 45000, extraBody: { enable_thinking: false }, workspace: join(root, 'files'), permissions: 'workspace', maxContextChars: 400000, historyChars: 12000 };
  const session = createSession(store, slot.id, profile, TOOLS), requests = [], events = [];
  let respond = () => reply(), disposed = false;
  const agent = new Agent(store, () => 'fixture-key', async (profile, key, messages, tools, signal) => {
    const request = { profile: structuredClone(profile), key, messages: structuredClone(messages), tools: structuredClone(tools), signal };
    requests.push(request); return respond(request);
  }, policy);
  t.after(async () => { if (!disposed) { await agent.close(); store.close(); } rmSync(root, { recursive: true, force: true }); });
  return { root, store, slot, profile, session, agent, requests, events, respond: fn => { respond = fn; },
    async dispose() { await agent.close(); store.close(); disposed = true; } };
}
const run = (f, text = '虚构工作任务', options = { work: true }) => f.agent.run(f.session.id, text, event => f.events.push(event), options);
async function waiting(f) { for (let i = 0; i < 20 && !f.events.some(event => event.type === 'question'); i++) await tick(); return f.events.find(event => event.type === 'question').question; }
const progress = f => f.events.filter(event => event.type === 'work_progress').map(event => event.progress);

test('explicit selection and conservative detection keep ordinary chat configuration and shape unchanged', async t => {
  for (const text of ['你好', '如何修改代码？', '如果运行脚本会怎样', '聊聊目录结构', '你觉得这个项目怎么样']) assert.equal(actionableWork(text), false);
  for (const text of ['请读取文件 example.txt', '帮我修复代码', '列出目录 C:\\fixture', '运行脚本 example.py']) assert.equal(actionableWork(text), true);
  const f = setup(t); await run(f, '请读取文件 example.txt', { work: false });
  assert.equal(f.requests[0].profile.maxTokens, 8192); assert.equal(progress(f).length, 0);
  assert.equal(f.requests[0].tools.some(tool => tool.function.name === 'ask_user'), false);
  assert.deepEqual(f.events.at(-1), { type: 'done' }); assert.equal(f.events.find(event => event.type === 'message').workId, undefined);
  const before = f.store.messages(f.session.id); await assert.rejects(run(f, '不能保存', { work: 'yes' }), /布尔值/);
  assert.deepEqual(f.store.messages(f.session.id), before);
  await run(f, '请列出目录'); assert.equal(f.requests.at(-1).profile.maxTokens, 32768);
});

test('working profile uses the configured work budget, preserves provider fields and snapshot, and suppresses role polish/scene/automatic memory', async t => {
  const f = setup(t, { getWorkMaxTokens: () => 65536 });
  f.respond(() => reply('已完成虚构任务。<记忆>["不应自动保存的工作记忆"]</记忆>'));
  await run(f, '任务', { work: true, scene: { place: 'garden', period: 'day' } });
  const request = f.requests[0]; assert.equal(request.profile.maxTokens, 65536); assert.equal(request.profile.tokenParameter, 'max_completion_tokens');
  assert.deepEqual(request.profile.extraBody, f.profile.extraBody); assert.equal(request.key, 'fixture-key');
  assert.ok(request.messages.some(row => /工作模式/.test(row.content))); assert.equal(request.messages.some(row => /栖居 · 家园/.test(row.content)), false);
  assert.equal(request.messages.some(row => /工具操作完成后，仍以当前人设原有的口吻/.test(row.content)), false);
  assert.deepEqual(f.store.get('session', f.session.id).profile, f.session.profile); assert.deepEqual(f.store.get('session', f.session.id).system, f.session.system);
  assert.equal(f.store.list('memory').length, 0); assert.equal(f.store.get('session', f.session.id).pendingWork, undefined);
  assert.equal(prepareWork(f.session, 'x', { work: true }, 16384).profile.maxTokens, 16384);
});

test('actual tool batch records grounded completed progress after receipts, with stable IDs and no trace metadata in model history', async t => {
  const f = setup(t);
  f.respond(() => f.requests.length === 1 ? calls(['files_list', { path: '.' }], ['files_read', { path: 'missing-fixture.txt' }]) : reply());
  await run(f);
  const rows = progress(f), round = rows.find(row => row.phase === 'round');
  assert.equal(round.state, 'completed'); assert.deepEqual([round.succeeded, round.failed, round.skipped], [1, 1, 0]);
  assert.match(round.text, /完成1项，未完成1项/);
  const roundIndex = f.events.findIndex(event => event.progress === round), receiptIndexes = f.events.map((event, i) => event.type === 'message' && event.message.role === 'tool' ? i : -1).filter(i => i >= 0);
  assert.ok(receiptIndexes.every(i => i < roundIndex)); assert.equal(rows.filter(row => row.phase === 'round').length, 1);
  assert.deepEqual(f.store.list('work_event'), rows);
  const view = f.store.chatView(f.session.id), complete = rows.at(-1);
  assert.equal(rows[0].startMessageId, view.messages[0].id); assert.equal(complete.finalMessageId, view.messages.at(-1).id);
  assert.equal(f.events.at(-1).workId, complete.workId); assert.equal(f.events.at(-1).messageId, complete.finalMessageId);
  for (const event of f.events.filter(event => event.type === 'message')) assert.equal(event.workId, complete.workId);
  assert.equal(f.events.filter(event => event.type === 'message').at(-1).workStage, 'final');
  for (const row of f.requests[1].messages) { assert.ok(['system', 'user', 'assistant', 'tool'].includes(row.role)); assert.equal(row.workId, undefined); assert.equal(row.workStage, undefined); }
  assert.equal(JSON.stringify(rows).includes('hidden fixture reasoning'), false);
  assert.equal(f.store.messages(f.session.id).some(row => row.workId || row.role === 'work_progress'), false);
});

test('ask_user waits within the same run and persists question; scoped answer becomes tool data without another approval', async t => {
  let approvals = 0; const f = setup(t, { approvals: { request: async () => { approvals++; return true; } } });
  f.respond(() => f.requests.length === 1 ? calls(['ask_user', { question: '输出哪种格式？', choices: ['Markdown', '纯文本'] }]) : reply('使用你选择的格式完成。'));
  const pending = run(f), question = await waiting(f);
  assert.equal(f.requests.length, 1); assert.deepEqual(f.store.get('session', f.session.id).pendingQuestion, question);
  assert.equal(f.store.get('work_question', question.id).status, 'pending'); assert.equal(f.agent.running.size, 1);
  assert.throws(() => f.agent.answerQuestion('another-session', { questionId: question.id, answer: 'Markdown' }), { status: 409 });
  assert.throws(() => f.agent.answerQuestion(f.session.id, { questionId: question.id, answer: '' }), { status: 400 });
  assert.deepEqual(f.agent.answerQuestion(f.session.id, { questionId: question.id, answer: 'Markdown' }), { ok: true }); await pending;
  assert.equal(approvals, 0); assert.equal(f.requests.length, 2); assert.equal(f.requests[0].signal, f.requests[1].signal);
  assert.deepEqual(JSON.parse(f.requests[1].messages.find(row => row.role === 'tool').content), { answer: 'Markdown' });
  assert.equal(f.store.get('work_question', question.id).answer, 'Markdown'); assert.equal(f.store.get('session', f.session.id).pendingQuestion, undefined);
  assert.throws(() => f.agent.answerQuestion(f.session.id, { questionId: question.id, answer: 'duplicate' }), { status: 409 });
});

test('skipping a question gives an explicit null/skipped tool receipt and resumes only once', async t => {
  const f = setup(t); f.respond(() => f.requests.length === 1 ? calls(['ask_user', { question: '需要指定颜色吗？' }]) : reply());
  const pending = run(f), question = await waiting(f); f.agent.answerQuestion(f.session.id, { questionId: question.id, answer: null }); await pending;
  assert.deepEqual(JSON.parse(f.requests[1].messages.find(row => row.role === 'tool').content), { skipped: true, answer: null });
  assert.equal(progress(f).find(row => row.phase === 'round').skipped, 1);
});

test('a bounded long user answer remains complete model tool data after JSON escaping', async t => {
  const f = setup(t); f.respond(() => f.requests.length === 1 ? calls(['ask_user', { question: '请提供必要的完整文本？' }]) : reply());
  const pending = run(f), question = await waiting(f), answer = '甲"\\'.repeat(3333);
  f.agent.answerQuestion(f.session.id, { questionId: question.id, answer }); await pending;
  const receipt = JSON.parse(f.requests[1].messages.find(row => row.role === 'tool').content);
  assert.deepEqual(receipt, { answer }); assert.equal(f.store.get('work_question', question.id).answer, answer);
});

test('a parallel ask_user batch defers every other action before and after clarification; a later write still requires approval', async t => {
  let approvals = 0; const f = setup(t, { getPermissions: () => 'ask', approvals: { request: async () => { approvals++; return false; } } });
  f.respond(() => f.requests.length === 1
    ? calls(['files_write', { path: 'before.txt', content: 'not executed' }], ['ask_user', { question: '请先指定输出格式？' }],
      ['files_write', { path: 'after.txt', content: 'not executed' }], ['ask_user', { question: '另一个问题应延期？' }])
    : f.requests.length === 2 ? calls(['files_write', { path: 'later.txt', content: 'still requires permission' }]) : reply());
  const pending = run(f), question = await waiting(f);
  assert.equal(approvals, 0); assert.equal(f.requests.length, 1); assert.equal(existsSync(join(f.profile.workspace, 'before.txt')), false);
  f.agent.answerQuestion(f.session.id, { questionId: question.id, answer: 'Markdown' }); await pending;
  assert.equal(approvals, 1); assert.equal(f.events.filter(event => event.type === 'question').length, 1);
  for (const name of ['before.txt', 'after.txt', 'later.txt']) assert.equal(existsSync(join(f.profile.workspace, name)), false);
  const receipts = f.requests[1].messages.filter(row => row.role === 'tool').map(row => JSON.parse(row.content));
  assert.equal(receipts.length, 4); assert.deepEqual(receipts[1], { answer: 'Markdown' });
  for (const index of [0, 2, 3]) { assert.equal(receipts[index].deferred, true); assert.equal(receipts[index].skipped, true); }
  const rounds = progress(f).filter(row => row.phase === 'round');
  assert.deepEqual([rounds[0].succeeded, rounds[0].failed, rounds[0].skipped], [1, 0, 3]);
  assert.equal(rounds[1].failed, 1);
});

test('stop cancels an unanswered question; retry keeps work identity/profile and repairs rather than replays the old ask', async t => {
  let budget = 65536; const f = setup(t, { getWorkMaxTokens: () => budget });
  f.respond(() => calls(['ask_user', { question: '继续前请提供目标文件？' }]));
  const pending = run(f).then(() => null, error => error), question = await waiting(f); f.agent.stop(f.session.id);
  assert.match((await pending).message, /停止|取消/); assert.equal(f.store.get('work_question', question.id).status, 'cancelled');
  let session = f.store.get('session', f.session.id); assert.equal(session.pendingQuestion, undefined); assert.equal(session.pendingWork.id, question.workId);
  const eventsBefore = f.store.list('work_event').length; budget = 32768; f.respond(() => reply());
  await run(f, undefined, { retry: true, work: false });
  assert.equal(f.requests.at(-1).profile.maxTokens, 32768); assert.equal(f.events.at(-1).workId, question.workId);
  assert.equal(f.requests.at(-1).messages.some(row => row.role === 'tool' && /上次执行中断/.test(row.content)), true);
  assert.equal(f.events.filter(event => event.type === 'question').length, 1); assert.ok(f.store.list('work_event').length > eventsBefore);
  session = f.store.get('session', f.session.id); assert.equal(session.pendingWork, undefined); assert.equal(session.profile.maxTokens, 8192);
});

test('shutdown/restart cancels stale pending questions without executing or resending; saved work can be retried explicitly', async t => {
  const f = setup(t); f.respond(() => calls(['ask_user', { question: '虚构未回答问题？' }]));
  const pending = run(f).catch(error => error), question = await waiting(f);
  await f.agent.close(); await pending; assert.equal(f.requests.length, 1, 'shutdown must not trigger a new provider round'); await f.dispose();
  // Recreate the durable state left by a process killed while a question waits.
  const killed = new Store(f.root), session = killed.get('session', f.session.id);
  killed.put('work_question', { ...question, status: 'pending' }); session.pendingQuestion = question; session.status = 'running'; killed.put('session', session); killed.close();
  const store = new Store(f.root), requests = [], agent = new Agent(store, () => 'fixture', async (...args) => { requests.push(args); return reply(); });
  try {
    assert.equal(requests.length, 0); assert.equal(store.get('session', f.session.id).pendingQuestion, undefined);
    assert.equal(store.get('work_question', question.id).status, 'cancelled');
    await agent.run(f.session.id, undefined, () => {}, { retry: true }); assert.equal(requests.length, 1); assert.equal(requests[0][0].maxTokens, 32768);
  } finally { await agent.close(); store.close(); }
});

test('work does not bypass existing file-write approval policy or permissions', async t => {
  let approvals = 0; const f = setup(t, { getPermissions: () => 'ask', approvals: { request: async () => { approvals++; return false; } } });
  f.respond(() => f.requests.length === 1 ? calls(['files_write', { path: 'no-write.txt', content: 'must not be written' }]) : reply('写入未获批准。'));
  await run(f); assert.equal(approvals, 1); assert.equal(existsSync(join(f.profile.workspace, 'no-write.txt')), false);
  assert.match(f.store.messages(f.session.id).find(row => row.role === 'tool').content, /未获批准/);
  assert.equal(progress(f).find(row => row.phase === 'round').failed, 1);
});

test('diary and manual summaries bypass work budget/tools/trace even when work is explicitly selected', async t => {
  const f = setup(t), slot = f.store.get('slot', f.slot.id);
  slot.save.data.diary = Array.from({ length: 20 }, (_, i) => ({ diaryId: 'fixture-' + i, content: '虚构日记' + i })); f.store.put('slot', slot);
  await run(f, '普通聊天', { work: false }); assert.equal(f.requests.length, 1);
  const summaries = f.agent.diarySummaries;
  await summaries.manual(f.slot.id, summaries.status(f.slot.id).next, f.session.profile, f.agent.callModel, f.agent.getKey);
  assert.equal(f.requests.at(-1).profile.maxTokens, 1200); assert.equal(f.requests.at(-1).tools, undefined);
  await run(f, DIARY_REQUEST, { diary: true, work: true });
  assert.equal(f.requests.at(-1).profile.maxTokens, 8192); assert.equal(f.requests.at(-1).tools.some(tool => tool.function.name === 'ask_user'), false);
  assert.equal(f.requests.at(-1).messages.some(row => /本轮.*工作模式/.test(row.content)), false); assert.equal(progress(f).length, 0);
});

test('work variants get the larger plain output budget while preserving no-tool staging and old branches', async t => {
  const f = setup(t); await run(f, '原输入', { work: false }); await run(f, '旧后续', { work: false });
  const old = f.store.messages(f.session.id), before = f.store.chatView(f.session.id);
  await run(f, undefined, { work: true, variant: { action: 'regenerate', messageId: before.messages[1].id, expectedRevision: before.revision } });
  const request = f.requests.at(-1); assert.equal(request.profile.maxTokens, 32768); assert.equal(request.tools, undefined);
  assert.equal(request.messages.some(row => /不得调用任何工具|不调用工具|禁止.*工具/.test(row.content)), true);
  let view = f.store.chatView(f.session.id), anchor = view.messages[1];
  f.store.selectChatVariant(f.session.id, { messageId: anchor.id, versionId: anchor.variants.versions[0].id, expectedRevision: view.revision });
  assert.deepEqual(f.store.messages(f.session.id), old); view = f.store.chatView(f.session.id);
  f.respond(() => calls(['ask_user', { question: '不应向用户提问' }]));
  const progressBefore = f.store.list('work_event');
  await assert.rejects(run(f, undefined, { work: true, variant: { action: 'regenerate', messageId: view.messages[1].id, expectedRevision: view.revision } }), /工具调用/);
  assert.deepEqual(f.store.messages(f.session.id), old); assert.equal(f.events.filter(event => event.type === 'question').length, 0);
  assert.deepEqual(f.store.list('work_event'), progressBefore, 'rolled-back variants leave no visible trace on the old branch');
  f.respond(() => reply()); view = f.store.chatView(f.session.id);
  await run(f, '编辑后的输入', { work: true, variant: { action: 'edit', messageId: view.messages[0].id, expectedRevision: view.revision } });
  view = f.store.chatView(f.session.id);
  const latest = f.store.list('work_event').at(-1);
  assert.equal(latest.startMessageId, view.messages[0].id); assert.equal(latest.finalMessageId, view.messages.at(-1).id);
});

test('discarding a run waiting on a question cancels and removes only its own saved work metadata', async t => {
  const f = setup(t); f.store.put('work_event', { id: 'other-event', sessionId: 'other-session' });
  f.respond(() => calls(['ask_user', { question: '未完成问题？' }]));
  const pending = run(f).catch(error => error); await waiting(f); await f.agent.remove(f.session.id, true); await pending;
  assert.deepEqual(f.store.list('work_event'), [{ id: 'other-event', sessionId: 'other-session' }]);
  assert.deepEqual(f.store.list('work_question'), []); assert.equal(f.store.get('session', f.session.id), null); assert.equal(f.agent.running.size, 0);
});
