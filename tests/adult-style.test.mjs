import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Agent, DIARY_REQUEST } from '../src/agent.mjs';
import { createSession } from '../src/prompts.mjs';
import { Store } from '../src/store.mjs';

const persona = '测试角色甲，29 岁，声音编辑。设定为虚构互动，她和 {{user}} 是彼此熟悉的成年恋人。';
const invitation = '开始双方自愿的虚构成人亲密互动，角色先开口。';
const marker = /【本轮成人文风】/;
const providerReply = (content, finish = 'stop') => ({ message: { content }, finish, usage: { input: 100, output: 10 } });

function setup(t, description = persona, ages = null) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-adult-style-'));
  const store = new Store(root);
  const slot = ages ? store.importSave({ slotId: 2, data: {
    gameData: { characterSystemData: { currentPersonaPackId: 'selected' } },
    diary: [],
    prompts: {
      other: { data: { description: '其他人设', age: 37 } },
      selected: { data: { description, age: ages[0], characters: ages.slice(1).map(age => ({ age })) } }
    }
  } }) : store.createSlot();
  if (!ages) store.updatePersona(slot.id, description);
  const config = { model: 'fixture', workspace: root, maxContextChars: 60000, permissions: 'workspace', historyChars: 12000 };
  const session = createSession(store, slot.id, config, []);
  const requests = [];
  let reply = () => providerReply('示例回复仅用于核对请求。');
  const agent = new Agent(store, () => '', async (profile, key, messages, tools) => {
    requests.push({ messages: structuredClone(messages), profile: structuredClone(profile), tools });
    return reply();
  });
  t.after(async () => {
    await agent.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    store, slot, session, config, requests,
    run: (text, opts) => agent.run(session.id, text, () => {}, opts),
    replyWith: fn => { reply = fn; },
    request: () => requests.at(-1).messages,
    view: () => store.chatView(session.id),
    history: () => store.messages(session.id)
  };
}

function instruction(fixture) {
  return fixture.request().find(row => row.role === 'system' && marker.test(row.content))?.content ?? '';
}

function regenerate(fixture, target = fixture.view().messages.at(-1)) {
  return fixture.run(undefined, { variant: {
    action: 'regenerate', messageId: target.id, expectedRevision: fixture.view().revision
  } });
}

test('known adult partners get conditional explicit phrasing on demand with immutable persona and request-only instructions', async t => {
  const f = setup(t);
  await f.run('普通话题');
  assert.equal(instruction(f), '');
  f.store.updatePersona(f.slot.id, '新的槽位人设未确认年龄。');
  await f.run('想听骚话喵');
  assert.match(instruction(f), /台词默认直白露骨/);
  assert.match(instruction(f), /双方自愿/);
  assert.deepEqual(f.request().slice(0, f.session.system.length), f.session.system);
  assert.deepEqual(f.store.get('session', f.session.id).system, f.session.system);
  assert.deepEqual(f.request().filter(row => row.role === 'user').map(row => row.content), ['普通话题', '想听骚话喵']);
  assert.equal(f.history().length, 4);
  assert.doesNotMatch(JSON.stringify(f.history()), marker);
  assert.ok(f.history().at(-1).adultStyleDirection);

  await f.run('慢一点');
  assert.match(instruction(f), /表达方向为「放慢节奏」/);
  assert.doesNotMatch(JSON.stringify(f.request()), /adultStyleDirection/);
  await f.run('先停一下');
  assert.equal(instruction(f), '');
  await f.run('继续');
  assert.equal(instruction(f), '');
  await f.run('双方还没有同意成人亲密互动');
  assert.equal(instruction(f), '');
  await f.run('双方尚未明确同意成人亲密互动');
  assert.equal(instruction(f), '');
});

test('age-unknown and known-minor roles stay outside adult drafting, including age declarations older than six turns', async t => {
  const unknown = setup(t, '年龄未知的虚构角色，她和 {{user}} 熟悉。');
  await unknown.run('露骨一点（凑近）');
  assert.equal(instruction(unknown), '');

  const tagged = setup(t, persona + '\n[职业: 高中生]');
  await tagged.run(invitation);
  assert.equal(instruction(tagged), '');

  const structured = setup(t, persona, [29, 17]);
  assert.deepEqual(structured.session.personaAges, [29, 17]);
  assert.doesNotMatch(JSON.stringify(structured.session.system), /personaAges|17/);
  await structured.run(invitation);
  assert.equal(instruction(structured), '');

  const incompleteCast = setup(t, persona, [29, null]);
  assert.deepEqual(incompleteCast.session.personaAges, [29, null]);
  await incompleteCast.run('淫语');
  assert.equal(instruction(incompleteCast), '');

  const unknownActor = setup(t, '她和 {{user}} 是熟悉的伴侣。玩家角色 29 岁。');
  await unknownActor.run('淫语');
  assert.equal(instruction(unknownActor), '');

  const prior = setup(t);
  prior.store.append(prior.session.id, { role: 'user', content: '对方现在16岁。' });
  for (let i = 0; i < 7; i++) {
    prior.store.append(prior.session.id, { role: 'user', content: '旧轮次' + i });
    prior.store.append(prior.session.id, { role: 'assistant', content: '已有回复' + i });
  }
  await prior.run(invitation);
  assert.equal(instruction(prior), '');

  const pastAge = setup(t, persona + ' 她17岁时曾在这里上学。');
  await pastAge.run('露骨一点（凑近）');
  assert.match(instruction(pastAge), /台词默认直白露骨/);
});

test('one-tap regeneration rotates all four directions and retains selected branch without quoting discarded text', async t => {
  const f = setup(t);
  let replyCount = 0;
  f.replyWith(() => providerReply('独有候选编号' + ++replyCount));
  await f.run(invitation);
  const original = f.view().messages.at(-1);
  const directions = [original.adultStyleDirection];
  for (let i = 0; i < 3; i++) {
    await regenerate(f);
    assert.match(instruction(f), /台词默认直白露骨/);
    assert.match(instruction(f), /同一轮的另一种回答/);
    assert.doesNotMatch(JSON.stringify(f.request()), /独有候选编号|adultStyleDirection/);
    assert.deepEqual(f.request().filter(row => row.role !== 'system'), [{ role: 'user', content: invitation }]);
    directions.push(f.history().at(-1).adultStyleDirection);
  }
  assert.deepEqual(new Set(directions), new Set(['direct', 'playful', 'lead', 'slow']));
  assert.equal(f.requests.length, 4);
  const selected = f.view().messages.at(-1);
  assert.equal(selected.variants.count, 4);
  f.store.selectChatVariant(f.session.id, { messageId: selected.id, versionId: original.id, expectedRevision: f.view().revision });
  assert.equal(f.history().at(-1).adultStyleDirection, directions[0]);
  assert.equal(f.history().at(-1).content, '独有候选编号1');
  await regenerate(f);
  assert.notEqual(f.history().at(-1).adultStyleDirection, directions[0]);
});

test('automatic output-length continuation uses one style choice and annotates the completed reply only', async t => {
  const f = setup(t);
  let i = 0;
  f.replyWith(() => ++i === 1 ? providerReply('示例前段', 'length') : providerReply('示例后段'));
  await f.run(invitation);
  const guides = f.requests.map(request => request.messages.find(row => row.role === 'system' && marker.test(row.content)).content);
  assert.equal(guides.length, 2);
  assert.equal(guides[0], guides[1]);
  assert.ok(!Object.hasOwn(f.history()[1], 'adultStyleDirection'));
  assert.ok(f.history().at(-1).adultStyleDirection);
  assert.doesNotMatch(JSON.stringify(f.request()), /adultStyleDirection/);
});

test('work, old work rerolls, first-speak and diary bypass the adult-only style', async t => {
  const work = setup(t);
  await work.run(invitation, { work: true });
  assert.equal(instruction(work), '');
  await regenerate(work);
  assert.equal(instruction(work), '');
  assert.ok(!Object.hasOwn(work.history().at(-1), 'adultStyleDirection'));

  const first = setup(t);
  await first.run(invitation, { firstSpeak: true }); // The draft is not part of the opening request.
  assert.equal(instruction(first), '');
  await regenerate(first);
  assert.equal(instruction(first), '');
  await first.run(invitation);
  await first.run('');
  assert.equal(instruction(first), '');

  const diary = setup(t);
  await diary.run(invitation);
  await diary.run(DIARY_REQUEST, { diary: true });
  assert.equal(instruction(diary), '');
  assert.ok(diary.store.get('session', diary.session.id).closed);
});
