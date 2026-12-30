import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, DIARY_REQUEST } from '../src/agent.mjs';
import { Store } from '../src/store.mjs';
import { TOOLS } from '../src/tools.mjs';
import { createSession } from '../src/prompts.mjs';
import { createTavernSlot, saveTavernPreset, selectTavernPreset } from '../src/tavern-store.mjs';
import { prepareTavernTemporary } from '../src/tavern-engine.mjs';
import { tavernCardKey } from '../src/persona.mjs';
import { saveUserPersona } from '../src/user-persona.mjs';
import { completion } from '../src/provider.mjs';

const card = {
  name: '小梨', description: '{{char}}是城南花店的店长，等{{user}}。', personality: '细心', scenario: '刚刚下过雨。',
  first_mes: '{{user}}来啦。', creator_notes: '作者备注不入正文', system_prompt: '角色规则 {{original}}',
  mes_example: '<bot>说话示例', post_history_instructions: '等待{{user}}行动',
  extensions: { depth_prompt: { prompt: '{{user}}已到店', depth: 1 }, scripts: ['脚本不执行'] },
  character_book: { name: '城南', entries: [{ keys: ['白山茶'], content: '{{char}}给{{user}}的卡内白山茶' },
    { constant: true, content: '过长'.repeat(6100) }, { keys: ['松树'], content: '松树未匹配' }] }
};
const preset = { name: '试验预设', sampling: { temperature: 0, max_tokens: 333, top_p: .76, frequency_penalty: .2,
  model: '不要换模型', tools: [{ name: 'no' }] }, prompts: [
  { identifier: 'main', content: '预设开头 {{char}} 和 {{user}}' },
  { identifier: 'charDescription' }, { identifier: 'chatHistory' },
  { identifier: 'again', content: '仅重抽提示', injection_trigger: ['regenerate'] },
  { identifier: 'more', content: '仅续聊提示', injection_trigger: ['continue'] }
] };
const books = [{ name: '额外书', entries: [{ constant: true, content: '{{user}}的附带书' }] }];
function transcript(lastFloor = 65, boundary = 15) {
  const rows = Array.from({ length: lastFloor + 1 }, (_, floor) => ({
    floor, timestamp: 1724000000000 + floor, role: floor % 2 ? 'assistant' : 'user',
    content: floor === 0 ? '当年我们在蓝莓谷埋下了青花瓷盒。' : '原文第' + floor + '层。' + '沿街的风吹着。'.repeat(110)
  }));
  return { character: card.name, user: '阿简', rows, lastFloor, boundary,
    summaries: [{ kind: 'main', start: 0, end: boundary, content: '我们约好以后回去翻相册。' }],
    states: [{ kind: 'character_status', content: '最后一层的关系状态' }] };
}
const text = request => request.messages.map(m => m.content).join('\n');
const profile = { model: 'fixture', baseURL: 'https://fixture.invalid/v1', maxTokens: 4096,
  tokenParameter: 'max_completion_tokens', extraBody: { flag: 1, tool_choice: 'required', tools: [{}] },
  temperature: .9, historyChars: 12000, maxContextChars: 100000, permissions: 'workspace', workspace: '', timeoutMs: 2000 };
function setup(t, draft = {}) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-tavern-engine-')), store = new Store(root), calls = [];
  const agent = new Agent(store, () => '', async (profile, key, messages, tools) => {
    calls.push(structuredClone({ profile, messages, tools }));
    return { message: { content: '本轮回复' + calls.length }, finish: 'stop', usage: {} };
  });
  t.after(async () => { await agent.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const { slot, session } = createTavernSlot(store, { data: card, user: '阿简', books, preset, ...draft }, profile, TOOLS);
  const send = (text, options = {}) => agent.run(session.id, text, undefined, options);
  const view = () => store.chatView(session.id);
  const change = (index, action = 'regenerate', text) => send(text, {
    variant: { action, expectedRevision: view().revision, messageId: view().messages[index].id }
  });
  return { store, agent, session, slot, send, calls, change, view };
}

test('角色卡按标记组装，各书独立匹配，采样仅覆盖本轮请求，重抽支持首句', async t => {
  const { session, store, calls, send, change } = setup(t);
  await assert.rejects(send('', { firstSpeak: true }), /已有聊天内容/);
  await send('白山茶还在吗？');
  const request = calls[0], body = text(request);
  for (const line of ['角色规则 预设开头 小梨 和 阿简', '小梨是城南花店的店长，等阿简。', '细心', '刚刚下过雨。',
    '阿简来啦。', '小梨说话示例', '小梨给阿简的卡内白山茶', '阿简的附带书', '等待阿简行动']) {
    assert.equal(body.split(line).length - 1, 1, line);
  }
  assert.ok(body.includes('过长'.repeat(6100)));
  assert.doesNotMatch(body, /作者备注|脚本不执行|松树未匹配|仅重抽|仅续聊|工具运行环境/);
  assert.ok(body.indexOf('阿简已到店') < body.indexOf('白山茶还在吗'));
  assert.equal(request.tools, undefined);
  assert.equal(request.profile.temperature, 0);
  assert.equal(request.profile.model, 'fixture');
  assert.equal(request.profile.maxTokens, 333);
  assert.equal(request.profile.tokenParameter, 'max_completion_tokens');
  assert.deepEqual(request.profile.extraBody, { flag: 1, top_p: .76, frequency_penalty: .2 });
  assert.deepEqual(store.get('session', session.id).profile, session.profile);
  await send('');
  assert.match(text(calls[1]), /空输入/);
  assert.match(text(calls[1]), /仅续聊提示/);
  assert.equal(calls[1].messages.filter(row => row.role === 'user').at(-1).content, '');
  await change(0);
  assert.match(text(calls[2]), /仅重抽提示/);
  assert.match(text(calls[2]), /自然开场/);
  assert.doesNotMatch(text(calls[2]), /阿简来啦|本轮回复1|白山茶还在吗/);
  assert.deepEqual(store.messages(session.id).map(row => row.content), ['本轮回复3']);
});

test('长档只发送最近 24 条且不超过 12000 字，召回保留来源，改写和切换分支时隔离后文', async t => {
  const { session, store, calls, send, change, view } = setup(t, { archive: transcript() });
  await send('还记得蓝莓谷吗？');
  const first = calls[0], report = store.get('session', session.id).tavernRecall;
  assert.match(text(first), /青花瓷盒/);
  assert.match(text(first), /以后回去翻相册/);
  assert.match(text(first), /最后一层的关系状态/);
  assert.doesNotMatch(text(first), /原文第20层|较早聊天的原文摘录/);
  assert.ok(report.turns <= 24 && report.chatChars <= 12000 && report.chars <= 4600);
  assert.ok(report.items.some(row => row.kind === 'quote' && row.start === 0));
  assert.ok(first.messages.every(row => !('tavernFloor' in row || 'tavernReprise' in row || 'timestamp' in row)));
  assert.match(store.messages(session.id)[4].content, /原文第20层/);
  await change(4, 'edit', '换去看展览吧。');
  assert.match(text(calls[1]), /换去看展览/);
  assert.doesNotMatch(text(calls[1]), /原文第20层|原文第65层|最后一层的关系状态|还记得蓝莓谷/);
  assert.equal(store.get('session', session.id).tavernRecall.boundary, 19);
  const selected = view().messages[4];
  store.selectChatVariant(session.id, { messageId: selected.id, expectedRevision: view().revision,
    versionId: selected.variants.versions.find(v => v.id !== selected.variants.selectedId).id });
  assert.deepEqual(store.get('session', session.id).tavernRecall, report);
  await send('稍等一下。');
  assert.match(text(calls[2]), /原文第65层/);
  assert.doesNotMatch(text(calls[2]), /换去看展览/);
});

test('导入末条是用户时直接回答原话，重播的已总结旧行不再写入日记', async t => {
  const { session, store, calls, send } = setup(t, { archive: transcript(8, 8) });
  const initial = store.messages(session.id).length;
  await send('');
  assert.equal(store.messages(session.id).length, initial + 1);
  assert.doesNotMatch(text(calls[0]), /空输入|仅续聊提示/);
  assert.match(calls[0].messages.filter(row => row.role === 'user').at(-1).content, /原文第8层/);
  await send(DIARY_REQUEST, { diary: true });
  assert.match(text(calls[1]), /本轮回复1/);
  assert.doesNotMatch(text(calls[1]), /原文第|本轮操作|预设开头|附带书|最后一层的关系状态/);
  assert.equal(calls[1].profile.maxTokens, 4096);
});

test('酒馆导入末层的原始用户行即使未答复也不因直接新发而丢失', async t => {
  const { agent, calls, send, store, session } = setup(t, { archive: transcript(8, 6) });
  const original = agent.callModel;
  agent.callModel = async () => { throw new Error('模拟中断'); };
  await assert.rejects(send(''), /模拟中断/);
  agent.callModel = original;
  await send('新的一句');
  assert.match(text(calls[0]), /原文第8层/);
  assert.equal(store.messages(session.id).at(-2).skipFailedInput, undefined);
  assert.equal(calls[0].messages.filter(row => row.role === 'user').at(-1).content, '新的一句');
});

test('只有预设时沿用桌面人设，关闭后恢复原请求；显式工作独立于卡和预设', async t => {
  const { agent, calls, store, send } = setup(t);
  await send('请做事', { work: true });
  assert.ok(calls[0].tools?.length);
  assert.doesNotMatch(text(calls[0]), /预设开头|附带书/);
  assert.equal(calls[0].profile.maxTokens, 32768);
  const other = store.createSlot('普通');
  store.updatePersona(other.id, 'name: 安琪\ndescription: 云端来客', '普通');
  const session = createSession(store, other.id, profile, TOOLS);
  const entry = saveTavernPreset(store, null, preset);
  selectTavernPreset(store, other.id, entry.id, '小安');
  await agent.run(session.id, '你好');
  assert.match(text(calls[1]), /预设开头 安琪 和 小安/);
  assert.match(text(calls[1]), /云端来客/);
  assert.doesNotMatch(text(calls[1]), /小梨|城南/);
  selectTavernPreset(store, other.id, '');
  await agent.run(session.id, '再见');
  assert.doesNotMatch(text(calls[2]), /预设开头/);
  assert.ok(calls[2].tools?.length);
  assert.equal(calls[2].profile.maxTokens, 4096);
});

test('临时窗口仅使用本次人设、书和预设，不带入正式附带书、档案或上次的角色', t => {
  const { store, slot, session } = setup(t, { archive: transcript() });
  const history = [{ role: 'user', content: '请看白山茶' }];
  const render = body => text(prepareTavernTemporary(store, {
    slot, body, history, profile, messages: [{ role: 'system', content: '临时聊天\n\n' + (body.persona || '快照副本') }, ...history]
  }));
  const current = render({});
  assert.match(current, /小梨给阿简的卡内白山茶/);
  assert.doesNotMatch(current, /快照副本|附带书|青花瓷盒|翻相册|最后一层/);
  const custom = render({ persona: '普通临时人设' });
  assert.match(custom, /普通临时人设/);
  assert.doesNotMatch(custom, /小梨|城南|卡内白山茶/);
  const imported = render({ persona: '临时卡副本', backup: {
    tavernCard: { name: '明心', description: '旅人', character_book: { entries: [{ constant: true, content: '临时书' }] } },
    meiju: { user: '小满' }, profile: {} } });
  assert.match(imported, /预设开头 明心 和 小满/);
  assert.match(imported, /临时书/);
  assert.doesNotMatch(imported, /临时卡副本|小梨|城南|阿简|附带书/);
  assert.equal(store.get('session', session.id).tavernRecall, undefined);
});

test('替换同槽角色卡后旧会话仍是原来的快照，不串入新角色的书和存档', async t => {
  const { store, slot, send, calls } = setup(t);
  const record = slot.save.data.prompts[tavernCardKey];
  record.data.name = '新来的店员';
  record.meiju.archive = transcript();
  store.put('slot', slot);
  await send('请看白山茶');
  assert.match(text(calls[0]), /小梨是城南花店的店长/);
  assert.doesNotMatch(text(calls[0]), /新来的店员|最后一层的关系状态|附带书/);
  assert.match(text(calls[0]), /预设开头 小梨/);
});

test('全局用户设定仅用于聊天，普通和酒馆首轮带图、续轮及其重抽仅保留文字，支持手动重发', async t => {
  const { store, slot, send, agent, calls, change, view } = setup(t);
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const description = '一位旅行者 {{lastMessage}} $&';
  saveUserPersona(store, { description, image });
  const visible = messages => {
    const rows = messages.filter(m => Array.isArray(m.content));
    assert.equal(rows.length, 1);
    assert.equal(rows[0], messages.find(m => m.role !== 'system'));
    assert.equal(rows[0].role, 'user');
    assert.equal(rows[0].content[1].image_url.url, image);
    assert.equal(JSON.stringify(messages).split(description).length, 2);
  };
  await send('你好');
  await send('');
  await change(view().messages.length - 1);
  const textOnly = messages => {
    assert.equal(messages.some(m => Array.isArray(m.content)), false);
    assert.equal(JSON.stringify(messages).split(description).length, 2);
  };
  visible(calls[0].messages);
  textOnly(calls[1].messages);
  textOnly(calls[2].messages);
  assert.equal(calls[1].messages.findLast(m => m.role !== 'system').content, '');
  assert.doesNotMatch(JSON.stringify(view()), /旅行者|image\/png/);
  const other = store.createSlot('其他');
  store.updatePersona(other.id, 'name: 小云', '其他');
  const session = createSession(store, other.id, profile, TOOLS);
  const entry = saveTavernPreset(store, 'inline', {name:'带用户', prompts:[{identifier:'main', content:'内嵌{{persona}}'}]});
  selectTavernPreset(store, slot.id, entry.id);
  await agent.run(session.id, '在吗');
  visible(calls.at(-1).messages);
  assert.match(text(calls.at(-1)), /内嵌【用户人设】/);
  selectTavernPreset(store, slot.id, '');
  await agent.run(session.id, '下午好');
  textOnly(calls.at(-1).messages);
  await agent.run(session.id, '再看看照片', undefined, {resendReferences:true});
  visible(calls.at(-1).messages);
  await agent.run(session.id, '聊聊今天吧');
  textOnly(calls.at(-1).messages);
  const history = [{role:'user',content:'临时'}];
  visible(prepareTavernTemporary(store, { slot:other, body:{persona:'临时角色'}, profile, history,
    messages:[{role:'system',content:'临时角色'},...history] }).messages);
  await agent.run(session.id, '整理文件', undefined, {work:true});
  assert.doesNotMatch(JSON.stringify(calls.at(-1).messages), /旅行者|image\/png/);
  await send(DIARY_REQUEST, {diary:true});
  assert.doesNotMatch(JSON.stringify(calls.at(-1).messages), /旅行者|image\/png/);
});

test('网关明确拒绝空输入时仅在请求副本补充续写指令，其他 400 不重试', async t => {
  const messages = [{ role: 'system', content: '自然续聊' }, { role: 'assistant', content: '来了。' },
    { role: 'user', content: '' }];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) return new Response('messages[2].content cannot be empty', { status: 422 });
    if (calls.length === 2) return Response.json({ choices: [{ message: { role: 'assistant', content: '继续' } }] });
    return new Response('invalid parameter', { status: 400 });
  });
  const result = await completion(profile, '', messages);
  assert.equal(result.message.content, '继续');
  assert.equal(messages.length, 3);
  assert.deepEqual(calls[0].messages, messages);
  assert.deepEqual(calls[1].messages.slice(0, 2), messages.slice(0, 2));
  assert.equal(calls[1].messages.at(-1).role, 'user');
  assert.match(calls[1].messages.at(-1).content, /续写/);
  assert.equal(messages.at(-1).content, '');
  await assert.rejects(completion(profile, '', messages), /HTTP 400/);
  assert.equal(calls.length, 3);
});

test('覆盖人设时默认保留局部书，同名全局书独立开关，重合内容只出现一次', async t=>{
  const {store,slot,agent,calls}=setup(t);
  const {localBookList,updateLocalBook}=await import('../src/tavern-store.mjs');
  const {importWorldInfo,updateWorldInfo}=await import('../src/world-info-library.mjs');
  const {book}=importWorldInfo(store,{name:'城南',content:JSON.stringify({entries:[
    {...card.character_book.entries[0]}, {constant:true,content:'全局心理描写'}
  ]})});
  store.updatePersona(slot.id,'name: 安琪\ndescription: 云端来客','普通');
  const session=createSession(store,slot.id,profile,TOOLS);
  let state=localBookList(store.get('slot',slot.id));
  const toggle=(key,enabled)=>state=updateLocalBook(store,slot.id,{revision:state.revision,key,enabled});
  const check=async(local,attached,global)=>{
    await agent.run(session.id,'白山茶还在吗？');
    const body=text(calls.at(-1));
    assert.match(body,/云端来客/);
    assert.doesNotMatch(body,/花店的店长|来啦。|仅重抽提示|本轮成人文风/);
    assert.equal((body.match(/卡内白山茶/g)||[]).length,Number(local||global));
    assert.equal(body.includes('过长'),local);
    assert.equal(body.includes('附带书'),attached);
    assert.equal(body.includes('全局心理描写'),global);
  };
  assert.deepEqual(state.books.map(b=>[b.key,b.enabled]),[['embedded',true],['attached-0',true]]);
  await check(true,true,true);
  const stale=state.revision;
  toggle('embedded',false);
  assert.throws(()=>updateLocalBook(store,slot.id,{revision:stale,key:'embedded',enabled:true}),/已变化/);
  await check(false,true,true);
  toggle('attached-0',false);
  updateWorldInfo(store,book.id,{enabled:false});
  await check(false,false,false);
  toggle('embedded',true);
  await check(true,false,false);
  selectTavernPreset(store,slot.id,'');
  await check(true,false,false);
});

test('导入时明确取消卡内书后，覆盖人设仍保留该选择，可以重新勾选', async t=>{
  const {store,slot,agent,calls}=setup(t,{withBook:false,books:[],preset:null});
  const {localBookList,updateLocalBook}=await import('../src/tavern-store.mjs');
  store.updatePersona(slot.id,'云端来客','普通');
  const session=createSession(store,slot.id,profile,TOOLS);
  const state=localBookList(store.get('slot',slot.id));
  assert.equal(state.books[0].enabled,false);
  await agent.run(session.id,'白山茶');
  assert.doesNotMatch(text(calls[0]),/卡内白山茶/);
  updateLocalBook(store,slot.id,{revision:state.revision,key:'embedded',enabled:true});
  await agent.run(session.id,'白山茶');
  assert.match(text(calls[1]),/卡内白山茶/);
});

test('旧覆盖会话可用同一张卡的局部书，替换卡后不会串入新书', async t=>{
  const {store,slot,agent,calls}=setup(t);
  store.updatePersona(slot.id,'云端来客','普通');
  const legacy=createSession(store,slot.id,profile,TOOLS);
  delete legacy.localBookIdentity;
  store.put('session',legacy);
  await agent.run(legacy.id,'白山茶');
  assert.match(text(calls.at(-1)),/卡内白山茶/);
  const fresh=createSession(store,slot.id,profile,TOOLS);
  const replacement=store.get('slot',slot.id);
  replacement.importedAt=Date.now()+1;
  replacement.save.data.prompts[tavernCardKey].data.character_book.entries=[{constant:true,content:'别的角色独有规则'}];
  store.put('slot',replacement);
  for (const previous of [fresh,legacy]){
    await agent.run(previous.id,'继续');
    assert.doesNotMatch(text(calls.at(-1)),/别的角色独有规则|卡内白山茶|附带书/);
  }
});
