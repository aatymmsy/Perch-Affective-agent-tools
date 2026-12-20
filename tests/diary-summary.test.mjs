import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Agent, DIARY_REQUEST } from '../src/agent.mjs';
import { createSession } from '../src/prompts.mjs';
import { prepareContext } from '../src/context.mjs';
import { TOOLS } from '../src/tools.mjs';
import { completion } from '../src/provider.mjs';
import { diaryEntries, diaryFingerprint, diaryCheckpoint, diarySummaries } from '../src/diary-summary.mjs';

const rows = (count, author = '甲') => Array.from({ length: count }, (_, i) => ({ diaryId: `${author}-${i}`, timestamp: i + 1, author, content: `${author}第${i + 1}篇：` + '虚构日记正文'.repeat(100) }));
const answer = (content = '正常聊天正文', finish = 'stop') => ({ message: { content }, finish, usage: { input: 10, output: 5 } });
const settle = () => new Promise(resolve => setImmediate(resolve));
function clock() {
  let now = 0, serial = 0; const timers = new Map();
  return { runtime: { now: () => now, setTimeout(fn, ms) { const id = ++serial; timers.set(id, { fn, at: now + ms }); return id; }, clearTimeout: id => timers.delete(id) },
    async tick(ms = 1000) {
      const end = now + ms;
      for (let n = 0; n < 200; n++) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].fn(); await settle();
        if (n === 199) throw Error('timer did not yield');
      }
      now = end; await settle();
    }, size: () => timers.size };
}
function setup(t, count = 20) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-diary-summary-')), store = new Store(root), time = clock();
  diarySummaries(store, time.runtime);
  const slot = store.createSlot('虚构槽位'); slot.save.data.diary = rows(count); store.put('slot', slot);
  const profile = { baseURL: 'https://provider.fixture.invalid/v1', model: 'fixture-model', tokenParameter: 'max_completion_tokens', maxTokens: 8192,
    temperature: null, extraBody: { enable_thinking: false, tool_choice: 'required', response_format: { type: 'json_object' } },
    workspace: join(root, 'files'), permissions: 'workspace', maxContextChars: 400000, timeoutMs: 45000 };
  const session = createSession(store, slot.id, profile, TOOLS), calls = [], events = [];
  let respond = async () => answer('累计摘要：保留作者、时间和事实。'), foreground = async () => answer();
  const callModel = async (p, key, messages, tools, signal) => {
    const summary = p.maxTokens === 1200;
    const call = { profile: structuredClone(p), key, messages: structuredClone(messages), tools: structuredClone(tools), signal, summary };
    calls.push(call); events.push(summary ? 'summary-start' : 'chat-start');
    return summary ? respond(call) : foreground(call);
  };
  const agent = new Agent(store, p => { assert.equal(p.baseURL, profile.baseURL); return 'fixture-key'; }, callModel);
  let closed = false;
  t.after(() => { if (!closed) store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store, time, slot, profile, session, calls, events, agent, callModel,
    summaries: () => calls.filter(c => c.summary), chats: () => calls.filter(c => !c.summary),
    cached: () => store.get('diary_summary', slot.id), respond: fn => { respond = fn; }, foreground: fn => { foreground = fn; },
    setRows(next) { const changed = store.get('slot', slot.id); changed.save.data.diary = next; store.put('slot', changed); },
    close() { store.close(); closed = true; }
  };
}
const run = (f, text = '你好') => f.agent.run(f.session.id, text, event => { if (event.type === 'done') f.events.push('chat-done'); });
function seed(f, count = 45) {
  const entries = diaryEntries(f.store.get('slot', f.slot.id));
  f.store.put('diary_summary', { id: f.slot.id, slotId: f.slot.id, count, fingerprint: diaryFingerprint(entries, count), text: '旧45篇有效摘要' });
}

const status = f => f.agent.diarySummaries.status(f.slot.id);
function manual(f, agent = f.agent, next = status(f).next) {
  return agent.diarySummaries.manual(f.slot.id, next, f.profile, agent.callModel, agent.getKey);
}
const write = (f, session = f.session) => f.agent.run(session.id, DIARY_REQUEST, () => {}, { diary: true });
const newSession = f => createSession(f.store, f.slot.id, f.profile, TOOLS);
test('ordinary replies read existing summaries but never start one, manual summary has isolated usage', async t => {
  const f = setup(t); let release;
  f.respond(() => new Promise(resolve => { release = resolve; }));
  const original = structuredClone(f.session.system);
  await run(f); await f.time.tick(120000); assert.deepEqual(f.events, ['chat-start', 'chat-done']);
  assert.equal(f.store.messages(f.session.id).at(-1).content, '正常聊天正文');
  assert.ok(f.chats()[0].messages.some(m => m.content.startsWith('参考日记') && m.content.length >= 6000));
  const task = manual(f); assert.equal(status(f).busy, true);
  const request = f.summaries()[0]; assert.equal(request.key, 'fixture-key'); assert.equal(request.profile.tokenParameter, 'max_completion_tokens');
  assert.equal(request.tools, undefined); assert.deepEqual(request.profile.extraBody, { enable_thinking: false }); assert.equal(request.profile.temperature, null);
  const material = JSON.parse(request.messages[1].content); assert.equal(material.diaries.length, 20); assert.equal(material.previousSummary, '');
  release(answer('后台持久摘要')); await task; assert.equal(status(f).input, 10); assert.equal(status(f).output, 5); assert.equal(f.cached().count, 20);
  await run(f, '第二轮'); assert.match(f.chats()[1].messages.find(m => m.content.startsWith('累计日记摘要')).content, /后台持久摘要/);
  await f.time.tick(120000); assert.equal(f.summaries().length, 1); assert.deepEqual(f.store.get('session', f.session.id).system, original);
  assert.equal(f.store.usages(f.session.id).filter(u => u.purpose === 'diary-summary').length, 0);
  assert.equal(f.store.usages(f.session.id).length, 2, '后台摘要不改变聊天轮次或最后一次用量');
  assert.equal(f.store.list('memory').length, 0); assert.deepEqual(f.store.exportSave(f.slot.id).data.diary, rows(20));
});

test('19 entries do not schedule; 20 entries created by ending a chat do schedule one batch', async t => {
  const f = setup(t, 19); await run(f); await f.time.tick(); assert.equal(f.summaries().length, 0);
  await f.agent.run(f.session.id, DIARY_REQUEST, () => {}, { diary: true });
  assert.equal(f.store.get('slot', f.slot.id).save.data.diary.length, 20); assert.equal(f.summaries().length, 0);
  await f.time.tick(); assert.equal(f.summaries().length, 1); assert.equal(f.cached().count, 20);
});

test('replaying an already saved diary cannot enqueue a summary', async t => {
  const f = setup(t, 19);
  f.store.addDiary(f.slot.id, '已保存的正文', f.session.id);
  await write(f); await f.time.tick(120000);
  assert.equal(f.summaries().length, 0);
  assert.equal(status(f).total, 20); assert.equal(status(f).batches, 1);
});

test('20-entry increments and valid legacy 45 counts persist across sessions and restart', async t => {
  const f = setup(t, 64); seed(f); await run(f); await f.time.tick(); assert.equal(f.summaries().length, 0);
  assert.match(f.chats()[0].messages.find(m => m.content.startsWith('累计日记摘要')).content, /旧45/);
  f.setRows(rows(65)); await run(f); await f.time.tick(); assert.equal(f.summaries().length, 0); await manual(f); assert.equal(f.cached().count, 65);
  const body = JSON.parse(f.summaries()[0].messages[1].content); assert.equal(body.previousSummary, '旧45篇有效摘要');
  assert.match(body.diaries[0].text, /^甲第46篇/); assert.match(body.diaries.at(-1).text, /^甲第65篇/);
  const next = createSession(f.store, f.slot.id, f.profile, TOOLS); await f.agent.run(next.id, '新会话'); await f.time.tick(120000); assert.equal(f.summaries().length, 1);
  f.close(); const reopened = new Store(f.root); const reopenedClock = clock(); diarySummaries(reopened, reopenedClock.runtime);
  let calls = 0; const agent = new Agent(reopened, () => 'fixture', async (p, k, messages) => { calls++; assert.ok(messages.some(m => m.content.startsWith('累计日记摘要'))); return answer(); });
  await agent.run(next.id, '重启继续'); await reopenedClock.tick(120000); assert.equal(calls, 1); assert.equal(reopened.get('diary_summary', f.slot.id).count, 65);
  reopened.close();
});

test('448 old entries never trigger on chat or non-boundary saves, only the newly completed batch runs automatically', async t => {
  const f = setup(t, 448);
  await run(f); await f.time.tick(120000); await run(f); await f.time.tick(120000);
  assert.equal(f.calls.length, 2); assert.equal(status(f).batches, 22);
  await write(f); await f.time.tick(120000); assert.equal(f.summaries().length, 0);
  f.setRows(rows(459)); await write(f, newSession(f)); await f.time.tick();
  assert.equal(f.summaries().length, 1); assert.equal(status(f).batches, 22);
  assert.match(JSON.parse(f.summaries()[0].messages[1].content).diaries[0].text, /^甲第441篇/);
  await manual(f); await f.time.tick(900000); assert.equal(f.summaries().length, 2);
  assert.match(JSON.parse(f.summaries()[1].messages[1].content).diaries[0].text, /^甲第1篇/);
  assert.equal(status(f).count, 40); assert.equal(status(f).batches, 21);
  for (let i=0; i<21; i++) await manual(f);
  assert.deepEqual(f.cached().later, []); assert.equal(status(f).count, 460); assert.equal(status(f).next, null);
  assert.equal(new Set(f.summaries().map(c => JSON.parse(c.messages[1].content).diaries[0].text)).size, 23);
});

test('shared coordinator blocks duplicates and stale manual requests, foreground always wins', async t => {
  const f = setup(t, 40), second = new Agent(f.store, () => 'fixture-key', f.callModel);
  const key = status(f).next;
  await manual(f); await assert.rejects(manual(f, second, key), /变化/);
  let release;
  f.respond(() => new Promise(resolve => { release = resolve; }));
  const running = manual(f); await assert.rejects(manual(f, second), /正在生成/);
  await second.run(newSession(f).id, '优先聊天'); assert.equal(f.summaries().at(-1).signal.aborted, true);
  release(answer('不能落盘')); await assert.rejects(running, /中断/); assert.equal(f.cached().count, 20);
  await f.time.tick(120000); assert.equal(f.summaries().length, 2);
});

test('switching slots cancels queued and in-flight jobs without mixing data', async t => {
  const f = setup(t, 19), slotB = f.store.createSlot('乙'); slotB.save.data.diary = rows(19, '乙'); f.store.put('slot', slotB);
  const sessionB = createSession(f.store, slotB.id, f.profile, TOOLS);
  await write(f); await write(f, sessionB); await f.time.tick();
  assert.equal(f.summaries().length, 1); assert.match(JSON.parse(f.summaries()[0].messages[1].content).diaries[0].text, /^乙第1篇/);
  assert.equal(f.cached(), null); assert.equal(f.store.get('diary_summary', slotB.id).count, 20);
  let release; f.respond(() => new Promise(resolve => { release = resolve; }));
  const job = manual(f); await f.agent.run(createSession(f.store, slotB.id, f.profile, TOOLS).id, '换回乙');
  assert.equal(f.summaries().at(-1).signal.aborted, true);
  release(answer('迟到甲摘要')); await assert.rejects(job); assert.equal(f.cached(), null);
});

test('editing/deleting diary invalidates cache and prevents stale commits, appending retains the prefix', async t => {
  const f = setup(t, 65); seed(f); let release;
  f.respond(() => new Promise(resolve => { release = resolve; })); const job = manual(f);
  const changed = rows(65); changed[0].content = '旧日记已纠正'; f.setRows(changed);
  assert.equal(f.cached(), null); assert.equal(f.summaries()[0].signal.aborted, true);
  release(answer('旧来源摘要')); await assert.rejects(job); assert.equal(f.cached(), null);
  const fresh = manual(f); f.setRows([...changed, ...rows(1, '乙')]);
  assert.equal(f.summaries()[1].signal.aborted, false); release(answer('修正摘要')); await fresh;
  assert.match(JSON.parse(f.summaries()[1].messages[1].content).diaries[0].text, /已纠正/);
  f.store.updatePersona(f.slot.id, '新的人设'); assert.equal(f.cached().count, 20);
  f.setRows(changed.slice(1)); assert.equal(f.cached(), null);
  assert.ok(!prepareContext(f.store, f.session).messages.some(m => m.content.startsWith('累计日记摘要')));
});

test('failure pauses across restart and later diary boundaries until explicit successful retry', async t => {
  const f = setup(t, 64); seed(f); f.respond(() => answer('截断内容', 'length'));
  await write(f); await f.time.tick(); assert.equal(f.cached().count, 45); assert.equal(status(f).paused, true);
  f.close(); const store = new Store(f.root);
  try {
    const time = clock(); diarySummaries(store, time.runtime);
    const agent = new Agent(store, () => 'fixture', f.callModel);
    const g = { ...f, store, agent, time };
    const slot = store.get('slot', f.slot.id); slot.save.data.diary.push(...rows(19, '乙')); store.put('slot', slot);
    const session = newSession(g); await agent.run(session.id, '继续聊天'); await write(g, session); await time.tick(9000000);
    assert.equal(f.summaries().length, 1); assert.equal(status(g).paused, true);
    f.respond(() => answer('恢复摘要')); await manual(g);
    assert.equal(status(g).count, 65); assert.equal(status(g).paused, false);
    await manual(g); assert.equal(status(g).count, 85);
  } finally { store.close(); }
});

test('store close aborts in-flight work and slot deletion removes cache and usage', async t => {
  const f = setup(t, 19); let release;
  f.respond(() => new Promise(resolve => { release = resolve; })); await write(f); await f.time.tick(); f.close();
  assert.equal(f.summaries()[0].signal.aborted, true); release(answer('关闭后的摘要')); await settle(); await f.time.tick(120000); assert.equal(f.time.size(), 0);
  const reopened = new Store(f.root); assert.equal(reopened.get('diary_summary', f.slot.id), null);
  reopened.put('diary_summary', { id: f.slot.id, slotId: f.slot.id, count: 20, text: '派生缓存' });
  reopened.deleteSlot(f.slot.id); assert.equal(reopened.get('diary_summary', f.slot.id), null);
  assert.equal(reopened.get('diary_summary_status', f.slot.id), null); reopened.close();
});

test('provider exceptions, tools-only replies and timeouts pause without changing chat or cache', async t => {
  const f = setup(t); f.respond(() => { throw Error('mock provider down'); }); await assert.rejects(manual(f), /暂停/);
  f.respond(() => ({ message: { content: '错误工具结果', tool_calls: [{}] } })); await assert.rejects(manual(f), /暂停/);
  f.respond(call => new Promise((resolve, reject) => call.signal.addEventListener('abort', () => reject(Error('timeout')))));
  const failed = assert.rejects(manual(f), /暂停/); await f.time.tick(45000); await failed;
  assert.equal(f.summaries().at(-1).signal.aborted, true); assert.equal(f.cached(), null); assert.equal(status(f).paused, true);
  await run(f); await f.time.tick(60000); assert.equal(f.summaries().length, 3);
});

test('a forged/unrelated checkpoint cannot cross canonical slot ownership and summaries are excluded from diary generation', async t => {
  const f = setup(t); f.store.put('diary_summary', { id: f.slot.id, slotId: 'other', count: 20, text: '错误槽位', fingerprint: diaryFingerprint(diaryEntries(f.slot), 20) });
  assert.equal(diaryCheckpoint(f.store, f.slot.id), null);
  await manual(f); assert.ok(prepareContext(f.store, f.session).messages.some(m => m.content.startsWith('累计日记摘要')));
  assert.ok(!prepareContext(f.store, f.session, { diary: true }).messages.some(m => m.content.startsWith('累计日记摘要')));
  assert.ok(!JSON.stringify(f.store.exportSave(f.slot.id)).includes('累计摘要'));
});

test('actual completion retains provider route and token parameter while omitting chat-only tool/JSON fields', async t => {
  const f = setup(t), requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://provider.fixture.invalid/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    const body = JSON.parse(options.body); requests.push(body);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: body.max_completion_tokens === 1200 ? '路由摘要' : '正常首答' } }] }), { status: 200 });
  });
  const agent = new Agent(f.store, () => 'fixture-key', completion);
  await agent.run(f.session.id, '实际completion夹具'); assert.equal(requests.length, 1);
  await f.time.tick(180000); assert.equal(requests.length, 1); await manual(f, agent); assert.equal(requests.length, 2);
  assert.equal(requests[1].model, f.profile.model); assert.equal(requests[1].max_completion_tokens, 1200);
  assert.equal(requests[1].max_tokens, undefined); assert.equal(requests[1].tools, undefined);
  assert.equal(requests[1].tool_choice, undefined); assert.equal(requests[1].response_format, undefined);
  assert.equal(requests[1].enable_thinking, false); assert.equal(f.cached().count, 20);
  assert.equal(f.store.usages(f.session.id).length, 1);
});

test('checkpoint/read/register/begin/finish failures do not turn a valid foreground answer into an error', async t => {
  const f = setup(t);
  f.store.db.prepare('INSERT INTO docs VALUES (?,?,?)').run('diary_summary', f.slot.id, '{invalid-json');
  await run(f); assert.equal(f.chats().length, 1); assert.equal(f.store.get('session', f.session.id).status, 'idle');
  const coordinator = f.agent.diarySummaries, original = coordinator.begin;
  coordinator.begin = () => { throw Error('optional begin failed'); };
  coordinator.afterDiary = () => { throw Error('optional registration failed'); };
  coordinator.finish = () => { throw Error('optional finish failed'); };
  const result = await run(f, '仍然有效的聊天'); assert.equal(result.content, '正常聊天正文');
  assert.equal(f.agent.running.size, 0); assert.equal(f.store.get('session', f.session.id).status, 'idle');
  coordinator.begin = original;
  await write(f); assert.equal(f.store.get('session', f.session.id).closed, true);
  assert.equal(f.store.list('diary').length, 1);
});

test('graceful agent close awaits an aborted background job and prevents new work after foreground completion', async t => {
  const f = setup(t); let exit, aborted = false;
  f.respond(call => new Promise((resolve, reject) => { exit = () => reject(Error('stopped')); call.signal.addEventListener('abort', () => { aborted = true; }); }));
  const pending = assert.rejects(manual(f), /中断/); let closed = false;
  const closing = f.agent.close().then(() => { closed = true; });
  await settle(); assert.equal(aborted, true); assert.equal(closed, false);
  exit(); await closing; await pending; assert.equal(closed, true); assert.equal(f.cached(), null);
  await run(f, '关闭调度后不新增摘要'); await f.time.tick(120000); assert.equal(f.summaries().length, 1);
});
