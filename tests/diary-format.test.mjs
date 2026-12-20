import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Agent, DIARY_REQUEST } from '../src/agent.mjs';
import { createSession } from '../src/prompts.mjs';
import { TOOLS } from '../src/tools.mjs';
import { validDiaryTimestamp, diaryWritingTime, cleanDiaryWritingTime, stampDiary } from '../src/diary-format.mjs';

const reply = (content, finish = 'stop') => ({ message: { content }, finish, usage: { input: 10, output: 5 } });
const beforeMidnight = new Date(2026, 10, 22, 23, 59, 58).getTime();
const afterMidnight = beforeMidnight + 5000;
const expected = '【日记书写时间为2026年11月22日23点】';
const countHeaders = text => (text.match(/【日记书写时间为/g) || []).length;
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-diary-format-')), store = new Store(root), slot = store.createSlot('虚构日记作者');
  const profile = { model: 'fixture', baseURL: 'https://fixture.invalid/v1', maxTokens: 8192, tokenParameter: 'max_completion_tokens',
    temperature: null, timeoutMs: 1000, extraBody: {}, workspace: join(root, 'files'), permissions: 'workspace', maxContextChars: 400000, historyChars: 12000 };
  const session = createSession(store, slot.id, profile, TOOLS), requests = [], events = [];
  let respond = () => reply('今天整理了虚构花园。');
  const model = async (profile, key, messages) => {
    requests.push({ profile: structuredClone(profile), messages: structuredClone(messages) });
    return respond();
  };
  const agent = new Agent(store, () => 'fixture-key', model);
  t.after(async () => { await agent.close(); try { store.close(); } catch {} rmSync(root, { recursive: true, force: true }); });
  return { root, store, slot, session, profile, requests, events, model, agent, respond: fn => { respond = fn; } };
}
const run = (f, options = { diary: true }) => f.agent.run(f.session.id, options.retry ? undefined : DIARY_REQUEST, event => f.events.push(event), options);
const saved = f => f.store.list('diary')[0];

test('writer time follows mobile local calendar and hour, validates timestamps without rejecting epoch zero', () => {
  assert.equal(diaryWritingTime(beforeMidnight), expected);
  assert.equal(diaryWritingTime(afterMidnight), '【日记书写时间为2026年11月23日0点】');
  assert.equal(validDiaryTimestamp(0), true);
  for (const invalid of [undefined, null, '', '123', NaN, Infinity, -Infinity, 8640000000000001]) {
    assert.equal(validDiaryTimestamp(invalid), false);
    assert.throws(() => diaryWritingTime(invalid), /时间无效/);
  }
});

test('diary formatter replaces duplicate model metadata but preserves narrative quotations and other headings', () => {
  const wrong = '【日记书写时间为2001年1月1日1点】';
  const body = '【甲的日记】\n她说“' + wrong + '”时笑了。\n今天完成了整理。';
  assert.equal(stampDiary(wrong + '\r\n' + body + '\n\n' + wrong + wrong + '\n', beforeMidnight), body + '\n\n' + expected);
  assert.equal(stampDiary(stampDiary('正文', beforeMidnight), beforeMidnight), '正文\n\n' + expected);
  assert.equal(cleanDiaryWritingTime(' 前半段\n'), ' 前半段\n');
  assert.throws(() => stampDiary(wrong + '\n' + wrong, beforeMidnight), /没有正文/);
  assert.throws(() => stampDiary('', beforeMidnight), /没有正文/);
});

test('actual Agent stamps live final message, returned diary and both storage forms while retaining raw chat behavior', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  const f = setup(t), original = structuredClone(f.session);
  f.respond(() => { assert.equal(f.store.get('session', f.session.id).pendingDiaryTimestamp, beforeMidnight); t.mock.timers.setTime(afterMidnight); return reply('【甲的日记】\n今天整理了虚构花园。'); });
  const result = await run(f), diary = saved(f), slotDiary = f.store.get('slot', f.slot.id).save.data.diary[0];
  const wanted = '【甲的日记】\n今天整理了虚构花园。\n\n' + expected;
  assert.equal(diary.content, wanted); assert.equal(diary.timestamp, beforeMidnight);
  assert.equal(slotDiary.content, wanted); assert.equal(slotDiary.timestamp, beforeMidnight);
  assert.equal(slotDiary.date, new Date(beforeMidnight).toLocaleDateString('zh-CN'));
  assert.equal(result.content, wanted); assert.equal(f.events.find(event => event.type === 'message').message.content, wanted);
  assert.deepEqual(f.events.find(event => event.type === 'diary').diary, diary);
  assert.equal(f.store.messages(f.session.id).at(-1).content, wanted);
  const session = f.store.get('session', f.session.id);
  assert.equal(session.closed, true); assert.equal(session.pendingDiary, false); assert.equal(session.pendingDiaryTimestamp, undefined);
  assert.deepEqual(session.system, original.system); assert.deepEqual(session.profile, original.profile);
  assert.equal(f.requests[0].messages.some(message => message.content?.includes('日记书写时间为')), false);
  assert.equal(f.store.list('memory').length, 0);
});

test('length segments omit writer metadata, keep join whitespace, and final end_turn receives one captured footer', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  const f = setup(t); let calls = 0;
  f.respond(() => ++calls === 1 ? reply('【日记书写时间为错误时间】\nfirst', 'length') : (t.mock.timers.setTime(afterMidnight), reply(' second\n【日记书写时间为另一个错误时间】', 'end_turn')));
  await run(f);
  const messages = f.events.filter(event => event.type === 'message' && event.message.role === 'assistant').map(event => event.message.content);
  assert.equal(messages[0], 'first'); assert.equal(messages[1], ' second\n\n' + expected);
  assert.equal(saved(f).content, 'first second\n\n' + expected); assert.equal(countHeaders(saved(f).content), 1);
  assert.equal(f.requests[1].messages.some(message => message.content?.includes('错误时间')), false);
  assert.equal(f.requests.length, 2);
});

test('network failure retry across midnight preserves durable timestamp and a single diary request', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  const f = setup(t); f.respond(() => { throw new Error('虚构网络失败'); });
  await assert.rejects(run(f), /虚构网络失败/);
  assert.equal(f.store.get('session', f.session.id).pendingDiaryTimestamp, beforeMidnight);
  assert.equal(f.store.get('session', f.session.id).closed, false); assert.equal(f.store.list('diary').length, 0);
  t.mock.timers.setTime(afterMidnight); f.respond(() => reply('重试后完整正文'));
  await run(f, { retry: true });
  assert.equal(saved(f).content, '重试后完整正文\n\n' + expected); assert.equal(saved(f).timestamp, beforeMidnight);
  assert.equal(f.store.messages(f.session.id).filter(message => message.role === 'user' && message.content === DIARY_REQUEST).length, 1);
});

test('persisted pending diary survives process reopen with its original local writing time', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  const f = setup(t); f.respond(() => { throw new Error('虚构中断'); });
  await assert.rejects(run(f), /虚构中断/); await f.agent.close(); f.store.close();
  t.mock.timers.setTime(afterMidnight);
  const reopened = new Store(f.root), agent = new Agent(reopened, () => '', async () => reply('重启后完成正文'));
  try {
    await agent.run(f.session.id, undefined, () => {}, { retry: true });
    assert.equal(reopened.list('diary')[0].timestamp, beforeMidnight); assert.equal(reopened.list('diary')[0].content, '重启后完成正文\n\n' + expected);
  } finally { await agent.close(); reopened.close(); }
});

test('legacy pending diary without a timestamp captures retry time once and reconstructs earlier fragments', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  const f = setup(t);
  f.store.append(f.session.id, { role: 'user', content: DIARY_REQUEST });
  f.store.append(f.session.id, { role: 'assistant', content: '早先正文\n\n【日记书写时间为旧模型时间】' });
  f.store.put('session', { ...f.session, pendingDiary: true, status: 'interrupted' });
  f.respond(() => { assert.equal(f.store.get('session', f.session.id).pendingDiaryTimestamp, beforeMidnight); t.mock.timers.setTime(afterMidnight); return reply('继续正文'); });
  await run(f, { retry: true });
  assert.equal(saved(f).content, '早先正文\n\n继续正文\n\n' + expected); assert.equal(countHeaders(saved(f).content), 1);
});

test('header-only responses cannot manufacture a valid diary and a later retry remains possible', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  const f = setup(t); f.respond(() => reply('【日记书写时间为模型时间】'));
  await assert.rejects(run(f), /连续返回空内容/);
  assert.equal(f.requests.length, 2); assert.equal(f.events.some(event => event.type === 'message'), false);
  assert.equal(f.store.list('diary').length, 0); assert.equal(f.store.get('session', f.session.id).closed, false);
  t.mock.timers.setTime(afterMidnight); f.respond(() => reply('有效正文')); await run(f, { retry: true });
  assert.equal(saved(f).content, '有效正文\n\n' + expected);
});

test('storage failure leaves pending time; retry normalizes earlier accepted final footer without duplicating saved diary', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  const f = setup(t), original = f.store.saveSessionDiary.bind(f.store); let fails = true;
  f.store.saveSessionDiary = (...args) => { if (fails) { fails = false; throw new Error('虚构写入失败'); } return original(...args); };
  f.respond(() => reply('第一段正文'));
  await assert.rejects(run(f), /虚构写入失败/);
  assert.equal(f.store.get('session', f.session.id).pendingDiaryTimestamp, beforeMidnight); assert.equal(f.store.list('diary').length, 0);
  t.mock.timers.setTime(afterMidnight); f.respond(() => reply('补充正文')); await run(f, { retry: true });
  assert.equal(countHeaders(saved(f).content), 1); assert.match(saved(f).content, /第一段正文.*补充正文/s); assert.ok(saved(f).content.endsWith(expected));
  const prior = structuredClone(saved(f)), revision = f.store.get('slot', f.slot.id).revision;
  assert.deepEqual(original(f.slot.id, '不应改写旧日记', f.session.id, afterMidnight), { diary: prior, created: false });
  assert.equal(f.store.get('slot', f.slot.id).revision, revision); assert.equal(f.store.list('diary').length, 1);
});

test('Store optional timestamp preserves legacy diaries and defaults, and invalid new timestamps roll back', t => {
  const f = setup(t), old = f.store.addDiary(f.slot.id, '过去的有效日记\n【日记书写时间为旧时间】', 'old-session', 1234);
  const raw = structuredClone(f.store.get('slot', f.slot.id));
  assert.deepEqual(f.store.addDiary(f.slot.id, '新正文', 'old-session', NaN), old);
  assert.deepEqual(f.store.get('slot', f.slot.id), raw);
  assert.throws(() => f.store.addDiary(f.slot.id, '新正文', 'new-session', NaN), /时间无效/);
  assert.deepEqual(f.store.get('slot', f.slot.id), raw);
  const start = Date.now(), current = f.store.addDiary(f.slot.id, '保持既有调用', 'default-session');
  assert.ok(current.timestamp >= start && current.timestamp <= Date.now());
  assert.equal(f.store.list('diary').length, 2); assert.equal(f.store.get('slot', f.slot.id).save.data.diary[0].content, old.content);
});

test('ordinary assistant output is untouched even if it contains the literal diary writer marker', async t => {
  const f = setup(t), text = '用户讨论【日记书写时间为示例】\n'; f.respond(() => reply(text));
  const result = await f.agent.run(f.session.id, '讨论格式', event => f.events.push(event));
  assert.equal(result.content, text); assert.equal(f.store.messages(f.session.id).at(-1).content, text);
  assert.equal(f.events.find(event => event.type === 'message').message.content, text);
  assert.equal(f.store.get('session', f.session.id).pendingDiaryTimestamp, undefined); assert.equal(f.store.list('diary').length, 0);
});
