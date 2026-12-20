import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, hash } from '../src/store.mjs';
import { Agent, DIARY_REQUEST } from '../src/agent.mjs';
import { createSession } from '../src/prompts.mjs';
import { TOOLS } from '../src/tools.mjs';
import { contextChars } from '../src/images.mjs';
import { validateChatScene, addChatSceneContext } from '../src/chat-scene.mjs';

const enabled = { place: 'garden', period: 'day' };
const marker = '本轮采用「栖居 · 家园」场景。';
const reply = (content = '虚构的普通回复', finish = 'stop') => ({ message: { content }, finish, usage: { input: 10, output: 5 } });
const hasScene = messages => messages.some(row => typeof row.content === 'string' && row.content.includes(marker));
function setup(t, diaryCount = 0) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-chat-scene-')), store = new Store(root), slot = store.createSlot('虚构人设');
  slot.save.data.diary = Array.from({ length: diaryCount }, (_, i) => ({ diaryId: 'synthetic-' + i, timestamp: i + 1, author: '甲', content: '虚构日记：一起照顾盆栽' + i }));
  store.put('slot', slot);
  const profile = { model: 'fixture', baseURL: 'https://fixture.invalid/v1', maxTokens: 8192, tokenParameter: 'max_completion_tokens',
    temperature: null, timeoutMs: 45000, extraBody: { enable_thinking: false }, workspace: join(root, 'files'), permissions: 'workspace', maxContextChars: 400000, historyChars: 12000 };
  const session = createSession(store, slot.id, profile, TOOLS), requests = [], events = [];
  let respond = () => reply();
  const agent = new Agent(store, () => 'fixture-key', async (profile, key, messages, tools, signal) => {
    const request = { profile: structuredClone(profile), key, messages: structuredClone(messages), tools: structuredClone(tools), signal };
    requests.push(request); return respond(request);
  });
  t.after(async () => { await agent.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store, slot, session, profile, agent, requests, events, respond: fn => { respond = fn; } };
}
const run = (f, text = '虚构用户输入', options = {}) => f.agent.run(f.session.id, text, value => f.events.push(value), options);

test('scene validation accepts the expanded catalogue and two periods, with immutable copied input and explicit off', () => {
  assert.equal(validateChatScene(undefined), null); assert.equal(validateChatScene(null), null);
  for (const place of ['garden', 'living', 'studio', 'pond', 'overview', 'floor2', 'bath-common', 'gym', 'roof', 'facade-north', 'flower-entry']) for (const period of ['day', 'night']) {
    const raw = { place, period }, normalized = validateChatScene(raw);
    assert.deepEqual(normalized, raw); assert.notEqual(normalized, raw); assert.equal(Object.isFrozen(normalized), true);
  }
  for (const value of [false, 1, '', [], {}, { place: 'garden' }, { period: 'day' }, { ...enabled, prompt: 'injected' },
    { place: 'constructor', period: 'day' }, { place: '__proto__', period: 'day' }, { place: 'Garden', period: 'day' },
    { place: 'garden', period: ' day' }, { place: ['garden'], period: 'day' }, { place: 'garden', period: ['day'] },
    Object.create(enabled), Object.assign(new Date(), enabled), { ...enabled, [Symbol('extra')]: true }])
    assert.throws(() => validateChatScene(value), /场景参数无效/);
});

test('request helper preserves raw identity when off, wrong slot or diary and never mutates snapshots/history', t => {
  const f = setup(t), messages = [...f.session.system, { role: 'user', content: '原始消息' }], original = structuredClone(messages);
  assert.equal(addChatSceneContext(f.store, f.session, messages, null), messages);
  assert.equal(addChatSceneContext(f.store, f.session, messages, enabled, { diary: true }), messages);
  const decorated = addChatSceneContext(f.store, f.session, messages, { place: 'studio', period: 'night' });
  assert.notEqual(decorated, messages); assert.deepEqual(messages, original); assert.equal(decorated.length, messages.length + 1);
  assert.match(decorated.at(-2).content, /朝南画室.*夜景.*不会推进日常时间/);
  assert.equal(decorated.at(-1), messages.at(-1)); assert.deepEqual(decorated.slice(0, -2), f.session.system);
  const slot = f.store.get('slot', f.slot.id); slot.phoneSlot = 2; slot.save.slotId = 1; f.store.put('slot', slot);
  assert.equal(addChatSceneContext(f.store, f.session, messages, enabled), messages, 'explicit canonical phoneSlot wins over save fallback');
  slot.phoneSlot = null; f.store.put('slot', slot); assert.equal(addChatSceneContext(f.store, f.session, messages, enabled), messages);
  f.store.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run('slot', f.slot.id);
  assert.equal(addChatSceneContext(f.store, f.session, messages, enabled), messages);
});

test('ordinary Agent scene is per request and counted in usage/hash without changing stored persona/profile/messages', async t => {
  const f = setup(t), system = structuredClone(f.session.system), profile = structuredClone(f.session.profile);
  await run(f, '无场景'); await run(f, '在庭院聊天', { scene: enabled });
  assert.equal(hasScene(f.requests[0].messages), false); assert.equal(hasScene(f.requests[1].messages), true);
  const request = f.requests[1], session = f.store.get('session', f.session.id), usage = f.store.usages(f.session.id).at(-1);
  assert.deepEqual(session.system, system); assert.deepEqual(session.profile, profile); assert.equal(session.scene, undefined);
  assert.deepEqual(request.messages.slice(0, system.length), system);
  assert.equal(usage.context.sentChars, contextChars(request.messages)); assert.equal(usage.requestChars, contextChars(request.messages));
  assert.equal(session.requestPrefixHash, hash({ system: request.messages.filter(row => row.role === 'system'), tools: request.tools, profile: request.profile }));
  assert.equal(hasScene(f.store.messages(f.session.id)), false); assert.equal(f.store.get('slot', f.slot.id).scene, undefined);
  await run(f, '回到普通聊天', { scene: null }); assert.equal(hasScene(f.requests.at(-1).messages), false);
});

test('canonical slot aliases are honored and ownership is reread before every continuation', async t => {
  const f = setup(t), alias = 'synthetic-old-slot';
  f.store.put('slot_alias', { id: alias, targetId: f.slot.id });
  const session = f.store.get('session', f.session.id); session.slotId = alias; f.store.put('session', session);
  const requested = { ...enabled }; let count = 0;
  f.respond(() => {
    if (++count === 1) {
      requested.place = 'pond'; requested.period = 'night';
      const slot = f.store.get('slot', f.slot.id); slot.phoneSlot = 2; f.store.put('slot', slot);
      return reply('虚构的分段内容', 'length');
    }
    return reply('虚构结尾');
  });
  await run(f, '同一轮跨段', { scene: requested });
  assert.equal(hasScene(f.requests[0].messages), true); assert.match(f.requests[0].messages.find(row => row.content?.includes(marker)).content, /庭院.*日景/);
  assert.equal(hasScene(f.requests[1].messages), false, 'a stale session snapshot cannot authorize the remapped slot');
});

test('first-speak uses scene context while preserving the original cue and a subsequent off round has no residual scene', async t => {
  const f = setup(t); await run(f, undefined, { firstSpeak: true, scene: { place: 'pond', period: 'night' } });
  assert.equal(hasScene(f.requests[0].messages), true); assert.match(f.requests[0].messages.find(row => row.content?.includes(marker)).content, /锦鲤池塘.*夜景/);
  assert.equal(f.store.messages(f.session.id)[0].content, globalThis.MeijuConversationStarter.request);
  await run(f, '自然接着聊'); assert.equal(hasScene(f.requests[1].messages), false);
});

test('edit and regenerate receive scene context with transactional old-branch recovery unchanged', async t => {
  const f = setup(t); await run(f, '原输入'); await run(f, '原后续'); const old = f.store.messages(f.session.id), before = f.store.chatView(f.session.id);
  await run(f, undefined, { scene: { place: 'living', period: 'night' }, variant: { action: 'regenerate', messageId: before.messages[1].id, expectedRevision: before.revision } });
  let view = f.store.chatView(f.session.id), request = f.requests.at(-1);
  assert.equal(hasScene(request.messages), true); assert.match(request.messages.find(row => row.content?.includes(marker)).content, /客餐厅.*夜景/);
  assert.deepEqual(request.messages.filter(row => row.role !== 'system'), [{ role: 'user', content: '原输入' }]); assert.equal(request.tools, undefined);
  let anchor = view.messages[1]; f.store.selectChatVariant(f.session.id, { messageId: anchor.id, versionId: anchor.variants.versions[0].id, expectedRevision: view.revision });
  assert.deepEqual(f.store.messages(f.session.id), old); view = f.store.chatView(f.session.id);
  await run(f, '修改后的虚构输入', { scene: enabled, variant: { action: 'edit', messageId: view.messages[0].id, expectedRevision: view.revision } });
  assert.equal(hasScene(f.requests.at(-1).messages), true); assert.equal(hasScene(f.store.messages(f.session.id)), false);
  assert.deepEqual(f.store.get('session', f.session.id).system, f.session.system);
  view = f.store.chatView(f.session.id); anchor = view.messages[0];
  f.store.selectChatVariant(f.session.id, { messageId: anchor.id, versionId: anchor.variants.versions[0].id, expectedRevision: view.revision });
  assert.deepEqual(f.store.messages(f.session.id), old);
});

test('diary generation and manual summary provider calls bypass scene context', async t => {
  const f = setup(t, 20); await run(f, '虚构的日常交流', { scene: enabled });
  assert.equal(hasScene(f.requests[0].messages), true);
  assert.equal(f.requests.length, 1);
  const summaries = f.agent.diarySummaries;
  await summaries.manual(f.slot.id, summaries.status(f.slot.id).next, f.session.profile, f.agent.callModel, f.agent.getKey);
  const summary = f.requests.find(request => request.profile.maxTokens === 1200);
  assert.ok(summary); assert.equal(hasScene(summary.messages), false); assert.equal(f.store.get('diary_summary', f.slot.id).count, 20);
  f.respond(() => reply('虚构日记正文')); await run(f, DIARY_REQUEST, { diary: true, scene: enabled });
  assert.equal(hasScene(f.requests.at(-1).messages), false); assert.equal(f.store.get('session', f.session.id).closed, true);
  assert.equal(f.store.get('slot', f.slot.id).save.data.diary.length, 21);
});

test('invalid scene input rejects ordinary and version runs before any durable mutation or provider call', async t => {
  const f = setup(t); await run(f); const raw = f.store.messages(f.session.id), session = f.store.get('session', f.session.id), view = f.store.chatView(f.session.id), usage = f.store.usages(f.session.id);
  for (const scene of [{ ...enabled, prompt: 'do not accept free text' }, { place: 'unknown', period: 'day' }, []]) {
    await assert.rejects(run(f, '不应保存', { scene }), /场景参数无效/);
    await assert.rejects(run(f, undefined, { scene, variant: { action: 'regenerate', messageId: view.messages[1].id } }), /场景参数无效/);
  }
  assert.equal(f.requests.length, 1); assert.equal(f.agent.running.size, 0);
  assert.deepEqual(f.store.messages(f.session.id), raw); assert.deepEqual(f.store.get('session', f.session.id), session);
  assert.deepEqual(f.store.chatView(f.session.id), view); assert.deepEqual(f.store.usages(f.session.id), usage);
});
