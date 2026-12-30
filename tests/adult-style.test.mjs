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

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-style-'));
  const store = new Store(root);
  const slot=store.createSlot();
  store.updatePersona(slot.id, persona);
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

test('旧世界书按条目条件匹配，聊天、续写、重抽不再切换额外文风',async t=>{
  const f=setup(t);
  const {parseWorldInfo}=await import('../src/world-info.mjs');
  const book=parseWorldInfo({entries:[
    {constant:true,content:'文风条目'},
    {key:['湖面'],content:'湖水倒影'},
    {constant:true,disable:true,content:'关闭的条目'}
  ]},'旧库');
  f.store.put('world_info',{...book,id:'legacy',enabled:true,adultOnly:true});
  await f.run('你好');
  assert.match(JSON.stringify(f.request()),/文风条目/);
  assert.doesNotMatch(JSON.stringify(f.request()),/湖水倒影|关闭的条目/);
  await f.run(invitation);
  await regenerate(f);
  await f.run('');
  for (const {messages} of f.requests) {
    assert.doesNotMatch(JSON.stringify(messages),marker);
    assert.equal(messages.filter(row=>row.content.includes('文风条目')).length,1);
  }
  assert.ok(!f.history().some(m=>m.adultStyleDirection));
  await f.run('我们看向湖面');
  assert.match(JSON.stringify(f.request()),/湖水倒影/);
});

test('世界书和预设共用总上下文，超过原限额的常驻条目可同时发出，剩余不足则保留整条',async t=>{
  const {withWorldInfo}=await import('../src/world-info-library.mjs');
  const {parseWorldInfo}=await import('../src/world-info.mjs');
  const {contextChars}=await import('../src/images.mjs');
  const book={...parseWorldInfo({entries:[
    {constant:true,content:'甲'.repeat(29000),order:100},
    {constant:true,content:'乙'.repeat(30000),order:50}
  ]},'书'),id:'book',enabled:true};
  const messages=[{role:'user',content:'你好'}];
  const session={profile:{maxContextChars:70000}};
  const render=rows=>[{role:'system',content:'预设'.repeat(4000)},...rows];
  let stats={};
  const full=withWorldInfo(messages,stats,[book],{session},render);
  assert.equal(stats.worldInfo.count,2);
  assert.ok(contextChars(full)>66000);
  session.profile.maxContextChars=61000;
  stats={};
  const fit=withWorldInfo(messages,stats,[book],{session},render);
  assert.equal(stats.worldInfo.count,1);
  assert.ok(contextChars(fit)<61000);
  assert.ok(fit.some(r=>r.content.endsWith('甲'.repeat(29000))));
  assert.ok(!fit.some(r=>r.content.includes('乙')));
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
