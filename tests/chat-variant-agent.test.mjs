import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Agent } from '../src/agent.mjs';
import { createSession } from '../src/prompts.mjs';
import { TOOLS } from '../src/tools.mjs';
import { contentText, contextChars } from '../src/images.mjs';

const reply = (content = '新的普通回复', finish = 'stop') => ({ message: { content }, finish, usage: { input: 100, output: 10, cached: 0, reported: true } });
const pause = () => new Promise(resolve => setImmediate(resolve));
const image = 'data:image/png;base64,' + readFileSync(new URL('../public/icon-256.png', import.meta.url)).toString('base64');
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-variant-agent-')), store = new Store(root), slot = store.createSlot('测试人设');
  const profile = { model: 'fixture', baseURL: 'https://fixture.invalid/v1', maxTokens: 8192, tokenParameter: 'max_completion_tokens',
    extraBody: { enable_thinking: false, tool_choice: 'required', tools: [{}], functions: [{}], function_call: 'auto' },
    workspace: join(root, 'files'), permissions: 'workspace', maxContextChars: 400000, historyChars: 12000 };
  const session = createSession(store, slot.id, profile, TOOLS), requests = [], events = [];
  let respond = () => reply();
  const agent = new Agent(store, () => 'fixture-key', async (profile, key, messages, tools, signal) => {
    const request = { profile: structuredClone(profile), key, messages: structuredClone(messages), tools: structuredClone(tools), signal };
    requests.push(request); return respond(request);
  });
  let closed = false;
  t.after(async () => { if (!closed) { await agent.close(); store.close(); } rmSync(root, { recursive: true, force: true }); });
  return { root, store, slot, session, profile, agent, requests, events, respond: fn => { respond = fn; },
    async closeOriginal() { await agent.close(); store.close(); closed = true; } };
}
const send = (f, text, options) => f.agent.run(f.session.id, text, event => f.events.push(event), options);
const view = f => f.store.chatView(f.session.id);
// A legacy chat may acquire a root branch UUID on its first version operation.
// Message identities, selected versions and revision must still remain stable.
const selection = v => ({ revision: v.revision, messages: v.messages.map(({ variants, ...row }) => ({ ...row,
  variants: { ...variants, versions: variants.versions.map(({ branchId, ...version }) => version) } })) });
const sameSelection = (f, old) => assert.deepEqual(selection(view(f)), selection(old));
function change(f, messageId, action = 'regenerate', text, extra = {}) {
  return send(f, text, { variant: { messageId, action, expectedRevision: view(f).revision }, ...extra });
}
async function twoRounds(f) {
  f.respond(() => reply('旧第一轮回复')); await send(f, '第一轮用户输入');
  f.respond(() => reply('旧分支后续回复')); await send(f, '旧分支后续输入');
  return { raw: f.store.messages(f.session.id), view: view(f), usages: f.store.usages(f.session.id), session: f.store.get('session', f.session.id) };
}
function select(f, message, version) {
  f.store.selectChatVariant(f.session.id, { messageId: message.id, versionId: version.id, expectedRevision: view(f).revision });
}

test('earlier regeneration stages locally until success, cuts at the same user, and preserves both continuations', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1]; let release;
  f.respond(() => new Promise(resolve => { release = resolve; })); const pending = change(f, target.id); await pause();
  assert.deepEqual(f.store.messages(f.session.id), old.raw); sameSelection(f, old.view);
  assert.deepEqual(f.store.usages(f.session.id), old.usages); assert.deepEqual(f.store.get('session', f.session.id), old.session);
  const request = f.requests.at(-1);
  assert.equal(request.tools, undefined); assert.deepEqual(request.profile.extraBody, { enable_thinking: false });
  assert.equal(request.key, 'fixture-key'); assert.equal(request.profile.tokenParameter, 'max_completion_tokens');
  assert.deepEqual(request.messages.filter(m => m.role !== 'system'), [{ role: 'user', content: '第一轮用户输入' }]);
  release(reply('新第一轮回复')); await pending;
  assert.equal(f.events.at(-1).messageId, view(f).messages.at(-1).id);
  assert.deepEqual(f.store.get('session', f.session.id).profile, old.session.profile);
  assert.deepEqual(f.store.messages(f.session.id).map(m => m.content), ['第一轮用户输入', '新第一轮回复']);
  let current = view(f).messages[1]; assert.equal(current.variants.count, 2);
  select(f, current, current.variants.versions.find(v => v.id !== current.variants.selectedId));
  assert.deepEqual(f.store.messages(f.session.id), old.raw);
  f.respond(() => reply('旧版新增后续')); await send(f, '从旧版继续'); const oldContinued = f.store.messages(f.session.id);
  current = view(f).messages[1]; select(f, current, current.variants.versions.find(v => v.id !== current.variants.selectedId));
  assert.equal(f.store.messages(f.session.id).length, 2);
  f.respond(() => reply('新版新增后续')); await send(f, '从新版继续'); const newContinued = f.store.messages(f.session.id);
  current = view(f).messages[1]; select(f, current, current.variants.versions.find(v => v.id !== current.variants.selectedId));
  assert.deepEqual(f.store.messages(f.session.id), oldContinued);
  current = view(f).messages[1]; select(f, current, current.variants.versions.find(v => v.id !== current.variants.selectedId));
  assert.deepEqual(f.store.messages(f.session.id), newContinued);
});

test('first input titles follow successful edits and version changes but leave named conversations intact', async t => {
  const f = setup(t), old = await twoRounds(f);
  const title = () => f.store.get('session', f.session.id).title;
  const first = () => view(f).messages[0];
  const revised = '改过的第一句'.repeat(8);
  f.respond(() => { throw new Error('模拟失败'); });
  await assert.rejects(change(f, first().id, 'edit', revised), /模拟失败/);
  assert.equal(title(), old.session.title);
  f.respond(() => reply());
  await change(f, first().id, 'edit', revised);
  const edited = first();
  assert.equal(title(), revised.slice(0, 32));
  select(f, edited, old.view.messages[0]);
  assert.equal(title(), old.session.title);
  select(f, first(), edited);
  assert.equal(title(), revised.slice(0, 32));
  f.store.put('session', { ...f.store.get('session', f.session.id), title: '保留的标题' });
  await change(f, first().id, 'edit', '再修改一次');
  assert.equal(title(), '保留的标题');
  select(f, first(), edited);
  assert.equal(title(), '保留的标题');
});

test('editing preserves the original attachment without resending and restores the entire old branch', async t => {
  const f = setup(t); await send(f, '原图问题', { images: [image] }); await send(f, '旧后续');
  const old = f.store.messages(f.session.id), target = view(f).messages[0];
  await change(f, target.id, 'edit', '修改后的图片问题');
  assert.equal(f.store.get('session', f.session.id).title, '修改后的图片问题');
  const user = f.requests.at(-1).messages.findLast(m => m.role === 'user');
  assert.equal(contentText(user.content), '修改后的图片问题'); assert.equal(user.content.find(p => p.type === 'image_url').image_url.url, image);
  assert.equal(f.store.messages(f.session.id).length, 2); let current = view(f).messages[0]; assert.equal(current.variants.count, 2);
  select(f, current, current.variants.versions.find(v => v.id !== current.variants.selectedId)); assert.deepEqual(f.store.messages(f.session.id), old);
  assert.equal(f.store.get('session', f.session.id).title, '原图问题');
  await change(f, view(f).messages[0].id, 'edit', '明确移除图片', { images: [] });
  assert.equal(f.requests.at(-1).messages.findLast(m => m.role === 'user').content, '明确移除图片');
});

test('provider failure or stop discards draft messages/usages and leaves original selection/status untouched', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1];
  f.respond(() => { throw Error('虚构provider失败'); }); await assert.rejects(change(f, target.id), /provider失败/);
  sameSelection(f, old.view); assert.deepEqual(f.store.messages(f.session.id), old.raw); assert.deepEqual(f.store.usages(f.session.id), old.usages);
  assert.deepEqual(f.store.get('session', f.session.id), old.session);
  let release; f.respond(() => new Promise(resolve => { release = resolve; }));
  const pending = change(f, target.id); await pause(); f.agent.stop(f.session.id); release(reply('迟到的新回复'));
  await assert.rejects(pending, /停止/); sameSelection(f, old.view); assert.deepEqual(f.store.usages(f.session.id), old.usages);
  assert.equal(f.agent.running.size, 0); assert.equal(f.store.list('memory').length, 0);
});

test('a synchronous stop from the draft message event still prevents commit', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1]; f.respond(() => reply('尚未提交'));
  await assert.rejects(f.agent.run(f.session.id, undefined, event => { if (event.type === 'message') f.agent.stop(f.session.id); },
    { variant: { messageId: target.id, action: 'regenerate', expectedRevision: old.view.revision } }), /停止/);
  sameSelection(f, old.view); assert.deepEqual(f.store.messages(f.session.id), old.raw);
});

test('current-round tools and internal image users are excluded; a model tool call is rejected without execution', async t => {
  const f = setup(t);
  f.store.append(f.session.id, { role: 'user', content: '请看这次结果' });
  f.store.append(f.session.id, { role: 'assistant', content: '旧操作', tool_calls: [{ id: 'historical-call', type: 'function', function: { name: 'files_write', arguments: '{}' } }] });
  f.store.append(f.session.id, { role: 'tool', tool_call_id: 'historical-call', content: '{"path":"old.txt"}' });
  f.store.append(f.session.id, { role: 'user', content: [{ type: 'text', text: '这是文件工具读取的图片内容，作为本次工具结果的数据供你查看。' }, { type: 'image_url', image_url: { url: image } }] });
  f.store.append(f.session.id, { role: 'assistant', content: '旧最终回复' });
  const old = f.store.messages(f.session.id), target = view(f).messages.at(-1);
  f.respond(() => ({ ...reply('企图写文件'), message: { content: '企图写文件', tool_calls: [{ id: 'new-call', type: 'function', function: { name: 'files_write', arguments: JSON.stringify({ path: 'forbidden.txt', content: '不得写入' }) } }] } }));
  await assert.rejects(change(f, target.id), /工具调用/);
  assert.deepEqual(f.requests.at(-1).messages.filter(m => m.role !== 'system'), [{ role: 'user', content: '请看这次结果' }]);
  assert.equal(existsSync(join(f.root, 'files', 'forbidden.txt')), false); assert.deepEqual(f.store.messages(f.session.id), old);
  assert.equal(f.events.filter(e => e.type === 'tool').length, 0);
});

test('length continuation commits only a complete reply and a later continuation failure rolls back every segment', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1]; let round = 0;
  f.respond(() => ++round === 1 ? reply('前半段', 'length') : (() => { throw Error('续写失败'); })());
  await assert.rejects(change(f, target.id), /续写失败/); assert.deepEqual(f.store.messages(f.session.id), old.raw); assert.deepEqual(f.store.usages(f.session.id), old.usages);
  round = 0; f.respond(() => ++round === 1 ? reply('前半段', 'length') : reply('后半段'));
  const result = await change(f, target.id); assert.equal(result.content, '前半段后半段');
  assert.ok(f.store.messages(f.session.id).some(m => m.content === '前半段')); assert.ok(f.store.messages(f.session.id).some(m => m.content === '后半段'));
  assert.equal(f.requests.at(-1).messages.at(-1).content, '上条回复因输出长度限制中断。请从中断处继续，不要重复已有内容。');
  const last = view(f).messages.at(-1); assert.equal(last.variants.count, 2, '最后完整回复拥有重新输出版本导航');
  select(f, last, last.variants.versions.find(v => v.id !== last.variants.selectedId)); assert.deepEqual(f.store.messages(f.session.id), old.raw);
});

test('empty output retries once, never creates an empty branch, and pure memory metadata also rolls back', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1];
  f.respond(() => reply('<记忆>[{"speaker":"小雪","text":"我记住了约定。","kind":"event"}]</记忆>'));
  await assert.rejects(change(f, target.id), /连续返回空/); sameSelection(f, old.view); assert.equal(f.store.list('memory').length, 0);
  let round = 0; f.respond(() => reply(++round === 1 ? '' : '有效重试回复'));
  await change(f, target.id); assert.equal(round, 2); assert.equal(f.store.messages(f.session.id).filter(m => m.role === 'user').length, 1);
});

test('successful publish remembers once; failed drafts cannot add durable memories', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1];
  const content = '说好了。<记忆>[{"speaker":"小雪","text":"哥哥答应冬天带我去旅行，我很期待。","kind":"event"}]</记忆>';
  f.respond(() => reply(content)); const result = await change(f, target.id);
  assert.equal(result.content, '说好了。'); assert.equal(f.store.list('memory').filter(m => m.content.includes('冬天')).length, 1);
  assert.ok(f.store.messages(f.session.id).at(-1).content.includes('<记忆>'));
});

test('closed/running/pending-diary sessions, stale IDs/revisions and conflicting options never call the provider', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1], before = f.requests.length;
  await assert.rejects(change(f, 'missing-id')); assert.equal(f.requests.length, before);
  await assert.rejects(send(f, undefined, { variant: { messageId: target.id, action: 'regenerate', expectedRevision: 'stale-revision' } }));
  await assert.rejects(change(f, target.id, 'regenerate', undefined, { diary: true }));
  await assert.rejects(change(f, target.id, 'regenerate', undefined, { retry: true }));
  f.store.put('session', { ...old.session, pendingDiary: true }); await assert.rejects(change(f, target.id), /日记|聊天/);
  f.store.put('session', { ...old.session, closed: true }); await assert.rejects(change(f, target.id), /结束/);
  f.store.put('session', old.session); let release; f.respond(() => new Promise(resolve => { release = resolve; }));
  const pending = change(f, target.id); await pause(); await assert.rejects(change(f, target.id), /运行/);
  release(reply()); await pending; assert.equal(f.requests.length, before + 1);
});

test('early-message reconstruction obeys normal history budget while stored old tails remain intact', async t => {
  const f = setup(t);
  for (let i = 0; i < 70; i++) { f.store.append(f.session.id, { role: 'user', content: `用户${i}：` + '长记录'.repeat(160) }); f.store.append(f.session.id, { role: 'assistant', content: `回复${i}：` + '长记录'.repeat(160) }); }
  const old = f.store.messages(f.session.id), target = view(f).messages[101];
  await change(f, target.id); const request = f.requests.at(-1);
  assert.ok(contextChars(request.messages) < 25000); assert.equal(contentText(request.messages.at(-1).content), old[100].content);
  assert.ok(!JSON.stringify(request.messages).includes('用户51：'));
  const current = view(f).messages.at(-1); select(f, current, current.variants.versions.find(v => v.id !== current.variants.selectedId));
  assert.deepEqual(f.store.messages(f.session.id), old);
});

test('first-speak and genuine legacy empty input remain original regeneration anchors without inserting a fake user', async t => {
  const f = setup(t); await send(f, '不应发送的草稿', { firstSpeak: true });
  const before = f.store.messages(f.session.id), target = view(f).messages.at(-1);
  await change(f, target.id); assert.equal(f.requests.at(-1).messages.at(-1).content, globalThis.MeijuConversationStarter.request);
  assert.equal(f.store.messages(f.session.id).filter(m => m.role === 'user').length, 1);
  await assert.rejects(change(f, view(f).messages[0].id, 'edit', '不能编辑隐藏开场请求'));
  f.store.append(f.session.id, { role: 'user', content: '' }); f.store.append(f.session.id, { role: 'assistant', content: '旧空轮回复' });
  await change(f, view(f).messages.at(-1).id); assert.equal(f.requests.at(-1).messages.at(-1).content, '');
  assert.equal(f.store.messages(f.session.id).filter(m => m.role === 'user' && m.content === '').length, 1);
  assert.equal(before[0].content, globalThis.MeijuConversationStarter.request);
});

test('restarted Store switches old/new versions locally and ordinary continuation uses the selected prefix', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1];
  f.respond(() => reply('持久新版本')); await change(f, target.id); const newer = f.store.messages(f.session.id);
  await f.closeOriginal(); const reopened = new Store(f.root); let calls = 0;
  const agent = new Agent(reopened, () => '', async (p, key, messages) => { calls++; assert.equal(messages.find(m => m.role === 'assistant').content, '旧第一轮回复'); return reply('重启后的旧版后续'); });
  try {
    const current = reopened.chatView(f.session.id).messages[1];
    reopened.selectChatVariant(f.session.id, { messageId: current.id, versionId: current.variants.versions.find(v => v.id !== current.variants.selectedId).id, expectedRevision: reopened.chatView(f.session.id).revision });
    assert.deepEqual(reopened.messages(f.session.id), old.raw); assert.equal(calls, 0);
    await agent.run(f.session.id, '重启后继续旧版'); assert.equal(calls, 1);
    const again = reopened.chatView(f.session.id).messages[1]; reopened.selectChatVariant(f.session.id, { messageId: again.id, versionId: again.variants.versions.find(v => v.id !== again.variants.selectedId).id, expectedRevision: reopened.chatView(f.session.id).revision });
    assert.deepEqual(reopened.messages(f.session.id), newer); assert.equal(calls, 1);
  } finally { await agent.close(); reopened.close(); }
});

test('discarding during variant generation waits for rollback and removes all saved branch records', async t => {
  const f = setup(t), old = await twoRounds(f), target = old.view.messages[1]; f.respond(() => reply('成功新版本')); await change(f, target.id);
  let release; f.respond(() => new Promise(resolve => { release = resolve; })); const pending = change(f, view(f).messages[1].id); await pause();
  const removed = f.agent.remove(f.session.id, true); release(reply('迟到输出')); await assert.rejects(pending, /停止/); await removed;
  assert.equal(f.store.get('session', f.session.id), null); assert.deepEqual(f.store.messages(f.session.id), []); assert.equal(f.store.hasChatBranches(f.session.id), false);
  assert.equal(f.agent.running.size, 0); assert.equal(f.store.usages(f.session.id).length, 0);
});

test('three length continuations can each retry one empty response before the final complete reply', async t => {
  const f = setup(t); await send(f, '原用户输入'); const target = view(f).messages.at(-1); let requests = 0;
  f.respond(() => { requests++; if (requests % 2 === 1) return reply(''); return reply(`第${requests / 2}段`, requests === 8 ? 'stop' : 'length'); });
  const result = await change(f, target.id); assert.equal(result.content, '第1段第2段第3段第4段'); assert.equal(requests, 8);
  assert.equal(f.events.at(-1).messageId, view(f).messages.at(-1).id); assert.equal(view(f).messages.at(-1).variants.count, 2);
});

test('optional view metadata or memory failures after publish cannot report a successful version as failed', async t => {
  const f = setup(t); await send(f, '原用户输入'); const target = view(f).messages.at(-1);
  const begin = f.store.beginChatVariant.bind(f.store), put = f.store.put.bind(f.store);
  f.store.beginChatVariant = (...args) => {
    const stage = begin(...args), commit = stage.commit;
    stage.commit = () => {
      const originalView = f.store.chatBranches.view;
      f.store.chatBranches.view = () => { throw Error('optional view unavailable'); };
      try { return commit(); } finally { f.store.chatBranches.view = originalView; }
    };
    return stage;
  };
  f.store.put = (kind, row) => { if (kind === 'memory') throw Error('optional memory unavailable'); return put(kind, row); };
  f.respond(() => reply('已成功发布。<记忆>[{"speaker":"小雪","text":"哥哥答应冬天带我去旅行，我很期待。","kind":"event"}]</记忆>'));
  const result = await change(f, target.id); assert.equal(result.content, '已成功发布。');
  assert.equal(f.events.at(-1).type, 'done'); assert.equal(f.events.at(-1).messageId, view(f).messages.at(-1).id);
  assert.equal(f.events.filter(e => e.type === 'error').length, 0); assert.equal(view(f).messages.at(-1).variants.count, 2);
  assert.equal(f.store.get('session', f.session.id).status, 'idle');
});
