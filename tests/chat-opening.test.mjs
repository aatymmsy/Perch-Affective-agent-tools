import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createSession } from '../src/prompts.mjs';
import { Agent } from '../src/agent.mjs';
import { makeOpening, isManualFirst } from '../src/chat-opening.mjs';
import { TOOLS } from '../src/tools.mjs';
import { saveUserPersona, saveRoleImage } from '../src/user-persona.mjs';
import { saveTavernPreset, selectTavernPreset } from '../src/tavern-store.mjs';
import { importWorldInfo } from '../src/world-info-library.mjs';
import { contextChars } from '../src/images.mjs';
import { completion } from '../src/provider.mjs';
import { getHistory } from '../src/chat-history.mjs';
import { migrateMemories } from '../src/memory.mjs';
import { startApp } from '../src/server.mjs';

const topic = '我们约好下次一起去公园拍照。';
const img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const success = (content = '想带哪台相机？') => ({ message: {content}, finish:'stop', usage:{ input:111, output:22 } });
const diary = {firstSpeak:true, openingMode:'diary'};
const instant = {firstSpeak:true, openingMode:'instant'};
const profile = {baseURL:'https://api.openai.com/v1',model:'fixture', workspace:'', permissions:'workspace', historyChars:12000,
  maxContextChars:100000, maxTokens:8192, extraBody:{tools:[{}], tool_choice:'required', previous_response_id:'old'}};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'meiju-first-')), store = new Store(root);
  const slot = store.createSlot('花店');
  const bio = { name:'小梨', description:'在花店工作。喜欢画画。', personality:'做事很细心。',
    scenario:'场景脚本', mes_example:'整段示例', system_prompt:'额外指令', character_book:{entries:[{content:'内置条目'}]} };
  store.updatePersona(slot.id, JSON.stringify({data:bio}));
  store.addDiary(slot.id, '其余日记正文不应出现。\n' + topic,'demo');
  store.put('memory',{id:'memo',slotId:slot.id,content:'单独存放的记忆',timestamp:1});
  saveUserPersona(store,{description:'经常旅行', image:img});
  importWorldInfo(store,{name:'测试书',content:JSON.stringify({entries:[{constant:true,content:'常驻世界书样本'}]})});
  const preset = saveTavernPreset(store, 'test', {name:'试验预设', prompts:[
    {identifier:'main',content:'长篇要求测试'},{identifier:'chatHistory'}
  ]});
  selectTavernPreset(store,slot.id,preset.id);
  const session = createSession(store,slot.id,profile,TOOLS);
  saveRoleImage(store,session.roleImageKey,img);
  const calls=[],queue=[];
  const agent = new Agent(store,()=>'',async (p,k,messages,tools) => {
    calls.push(structuredClone({p,messages,tools}));
    const result=queue.shift();
    if (result instanceof Error) throw result;
    return result || success();
  });
  t.after(async()=>{ await agent.close(); store.close(); rmSync(root,{recursive:true,force:true}); });
  const run = (text,options) => agent.run(session.id,text,undefined,options);
  const view = () => store.chatView(session.id);
  const reroll = (options={}) => run(undefined,{...options,variant:{
    action:'regenerate',messageId:view().messages.at(-1).id,expectedRevision:view().revision
  }});
  return {store,slot,session,run,view,reroll,calls,queue,last:()=>JSON.stringify(calls.at(-1).messages),
    usage:()=>store.usages(session.id).at(-1)};
}

test('日记首轮只选一条生活资料，跳过整套预设和工具，后续回复恢复原配置',async t=>{
  const f=fixture(t),slotBefore=f.store.get('slot',f.slot.id);
  await f.run('未发送的草稿',{...diary,images:['坏草稿'],scene:{place:'pond',period:'night'}});
  assert.equal(f.calls.length,1);
  for (const term of ['小梨','很细心','经常旅行',topic,'锦鲤池塘','夜景']) assert.ok(f.last().includes(term));
  assert.doesNotMatch(f.last(),/额外指令|整段示例|场景脚本|内置条目|长篇要求测试|常驻世界书样本|其余日记正文|单独存放的记忆|未发送的草稿/);
  assert.equal(f.calls[0].tools,undefined);
  assert.deepEqual(f.calls[0].p.extraBody,{});
  assert.equal(f.usage().context.sentChars,contextChars(f.calls[0].messages));
  assert.equal(f.usage().images,2);
  assert.equal(f.usage().context.parts.world,0);
  assert.equal(f.usage().context.opening.usedDiary,true);
  assert.equal(f.view().messages[0].action,null);
  assert.deepEqual(f.store.get('slot',f.slot.id),slotBefore);
  assert.deepEqual(f.store.get('session',f.session.id).system,f.session.system);
  assert.equal(f.store.list('memory').length,1);
  const history=getHistory(f.store,f.slot.id,f.session.id);
  assert.deepEqual(history.messages,[{role:'assistant',text:'想带哪台相机？'}]);
  await f.run('带一台老相机吧。');
  assert.equal(f.calls.length,2);
  assert.equal(f.usage().images,0);
  for (const term of ['经常旅行','常驻世界书样本','长篇要求测试','其余日记正文','想带哪台相机']) assert.ok(f.last().includes(term));
  assert.doesNotMatch(f.last(),/【结合日记开场】|【历史片段】|openingMode|锦鲤池塘/);
  assert.equal(f.usage().context.worldInfo.count,1);
});

test('同一槽位尽量避开最近开场话题，只有一条合适素材时仍可以用',async t=>{
  const f=fixture(t);
  await f.run(undefined,diary);
  const next=()=>makeOpening(f.store,f.session,'diary',null);
  assert.equal(next().diary.excerpt,topic);
  const other='下次打算去海边看日落。';
  f.store.addDiary(f.slot.id,other,'second');
  f.store.addDiary(f.slot.id,topic,'third');
  assert.equal(next().diary.excerpt,other);
  const prior=f.store.get('session',f.session.id).openingPlan;
  assert.notEqual(next().idea,prior.idea);
});

test('即时开场不查日记，重抽时不因切换工作模式而带入其他内容',async t=>{
  const f=fixture(t);
  await f.run(undefined,instant);
  assert.match(f.last(),/本地时段/);
  assert.doesNotMatch(f.last(),/公园拍照|单独存放|长篇要求|世界书样本/);
  f.queue.push({message:{refusal:'blocked'},usage:{input:20},finish:'stop'});
  await f.reroll({work:true});
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].tools,undefined);
  assert.equal(f.usage().outcome,'refusal');
  assert.equal(f.usage().variantAction,'regenerate');
  assert.equal(f.usage().images,2);
  assert.equal(f.view().messages[1].openingFallback,'refusal');
  assert.doesNotMatch(f.last(),/公园拍照|单独存放|长篇要求|世界书样本/);
  assert.equal(f.store.list('work_event').length,0);
  assert.equal(f.view().messages[1].variants.versions.length,2);
});

test('开场失败后重试沿用本次选材，不读取后来写入的日记，也不让开场生成长期记忆',async t=>{
  const f=fixture(t);
  f.queue.push(new Error('模拟网络断开'));
  await assert.rejects(f.run(undefined,diary),/模拟网络断开/);
  assert.equal(f.calls.length,1);
  f.store.addDiary(f.slot.id,'明天想去海边看日落。','next');
  f.queue.push(success('来挑相机吗？<记忆>[{"speaker":"小梨","text":"我答应明天要去远足。"}]</记忆>'));
  await f.run(undefined,{retry:true});
  assert.deepEqual(f.calls[1].messages,f.calls[0].messages);
  assert.equal(f.view().messages.length,2);
  migrateMemories(f.store);
  assert.equal(f.store.list('memory').length,1);
  await assert.rejects(f.run(undefined,instant),/已有聊天内容/);
  assert.equal(f.calls.length,2);
});

test('精简手动首句保留用户动作、图片与人设，拒答不替换，编辑和重抽后仍由用户开场',async t=>{
  const f=fixture(t);
  f.queue.push(success('抱歉，我无法满足这个请求。'));
  await f.run('盯——',{manualOpening:'light',images:[img],scene:{place:'pond',period:'day'}});
  assert.equal(f.calls.length,1);
  const first=f.calls[0], [user,assistant]=f.view().messages;
  assert.deepEqual(first.messages.at(-1),{role:'user',content:user.content});
  assert.equal(user.content[0].text,'盯——');
  assert.equal(user.content[1].image_url.url,img);
  assert.equal(user.action,'edit');
  assert.equal(first.tools,undefined);
  assert.deepEqual(first.p.extraBody,{});
  assert.equal(assistant.openingFallback,undefined);
  assert.equal(assistant.content,'抱歉，我无法满足这个请求。');
  assert.equal(f.usage().outcome,'refusal');
  assert.equal(f.usage().images,3);
  assert.equal(f.usage().context.opening,undefined);
  assert.equal(f.usage().context.manualOpening,'light');
  for (const term of ['小梨','经常旅行','锦鲤池塘','对方已经开场']) assert.ok(f.last().includes(term));
  const heavy=/常驻世界书样本|长篇要求测试|其余日记正文|单独存放的记忆|manualOpening|就从现在自然开口/;
  assert.doesNotMatch(f.last(),heavy);
  await f.reroll();
  assert.doesNotMatch(f.last(),heavy);
  assert.deepEqual(f.calls[1].messages.at(-1),first.messages.at(-1));
  await f.run('挥挥手',{variant:{action:'edit',messageId:user.id,expectedRevision:f.view().revision}});
  assert.equal(f.usage().images,3);
  assert.equal(f.calls[2].messages.at(-1).content[0].text,'挥挥手');
  assert.doesNotMatch(f.last(),heavy);
  assert.doesNotMatch(f.last(),/盯——/);
  assert.equal(getHistory(f.store,f.slot.id,f.session.id).messages[0].role,'user');
  await f.run('往下聊');
  assert.match(f.last(),/常驻世界书样本/);
  assert.match(f.last(),/挥挥手/);
  assert.doesNotMatch(f.last(),/manualOpening|对方已经开场/);
  assert.equal(f.usage().context.manualOpening,undefined);
  assert.equal(f.usage().images,0);
});

test('旧版手动首句被拒后可以原话精简重抽，显式完整开场尊重原选择',async t=>{
  for (const mode of [undefined,'full']) {
    const f=fixture(t);
    f.queue.push(success('我无法满足这个请求。'));
    await f.run('盯——',{manualOpening:mode});
    assert.match(f.last(),/常驻世界书样本/);
    assert.equal(f.usage().outcome,'refusal');
    await f.reroll();
    assert.equal(f.usage().context.manualOpening, mode || 'light');
    assert.equal(f.last().includes('常驻世界书样本'),mode === 'full');
    assert.equal(f.calls[1].messages.at(-1).content,'盯——');
    assert.equal(f.view().messages.at(-1).variants.versions.length,2);
  }
});

test('精简首句的异常重试、空白回复和分段续写不偷偷切回完整背景',async t=>{
  const f=fixture(t);
  f.queue.push(new Error('连接中断'),success(''),{...success('你看'),finish:'length'},success('什么呢？'));
  await assert.rejects(f.run('盯——',{manualOpening:'light'}),/连接中断/);
  await f.run(undefined,{retry:true});
  assert.equal(f.calls.length,4);
  for (const call of f.calls) {
    assert.equal(call.tools,undefined);
    assert.doesNotMatch(JSON.stringify(call.messages),/常驻世界书样本|manualOpening|长篇要求测试/);
  }
  assert.deepEqual(f.calls[2].messages,f.calls[0].messages);
  assert.deepEqual(f.calls[3].messages.at(-2),{role:'assistant',content:'你看'});
  assert.match(f.calls[3].messages.at(-1).content,/中断处继续/);
});

test('精简选项不接管自动判断的工作任务或恢复的历史',async t=>{
  const f=fixture(t);
  await f.run('请检查项目中的文件',{manualOpening:'light'});
  assert.ok(f.calls[0].tools.some(t=>t.function.name==='ask_user'));
  assert.equal(f.usage().context.manualOpening,undefined);
  const row={role:'user',content:'继续聊'};
  assert.equal(isManualFirst({originId:'from-mobile'},[row]),false);
  assert.equal(isManualFirst({tavernEnd:0},[row]),false);
  assert.equal(isManualFirst({},[{...row,tavernFloor:0}]),false);
  assert.equal(isManualFirst({},[{role:'assistant',content:'你好'},row]),false);
});

test('手动输入不被本地话题替换，参考图仅首轮和选中的一轮携带，普通附件独立',async t=>{
  const f=fixture(t);
  f.queue.push(success('I cannot fulfill this request.'));
  await f.run('你好');
  assert.match(f.last(),/按用户实际说的话回应/);
  assert.equal(f.calls[0].messages.at(-1).content,'你好');
  assert.equal(f.view().messages[1].content,'I cannot fulfill this request.');
  assert.equal(f.view().messages[1].openingFallback,undefined);
  assert.equal(f.usage().images,2);
  await f.run('这张好看吗？',{images:[img]});
  assert.equal(f.usage().images,1);
  assert.doesNotMatch(f.last(),/按用户实际说的话回应/);
  f.queue.push(new Error('连接中断'));
  await assert.rejects(f.run('重新看一下',{resendReferences:true}),/连接中断/);
  await f.run(undefined,{retry:true});
  assert.equal(f.usage().images,2);
  assert.doesNotMatch(f.last(),/resendReferences/);
  await f.run('聊点别的');
  assert.equal(f.usage().images,0);
});

test('普通输入不能伪造日记按钮，显式拒答和过滤不触发空正文重试', async t=>{
  const f=fixture(t);
  const literal=globalThis.MeijuConversationStarter.diaryRequest;
  await f.run(literal);
  assert.equal(f.usage().context.opening,undefined);
  assert.equal(f.view().messages[0].action,'edit');
  for(const [outcome,finish,refusal] of [['refusal','stop','拒绝'],['filtered','content_filter',null]]) {
    const before=f.calls.length;
    f.queue.push({message:{content:null,refusal},finish,usage:{}});
    await assert.rejects(f.run('手动输入'),/未自动重试/);
    assert.equal(f.usage().outcome,outcome);
    assert.equal(f.calls.length,before+1);
  }
});

test('仅回传过滤标记时保留接口用量，普通协议错误仍明确报错',async t=>{
  const values=[{choices:[{finish_reason:'content_filter'}],usage:{prompt_tokens:42}},
    {promptFeedback:{blockReason:'SAFETY'}}, {choices:[]}];
  t.mock.method(globalThis,'fetch', async()=>Response.json(values.shift()));
  const request=()=>completion({...profile,baseURL:'https://mock.invalid/v1'},'',[]);
  assert.equal((await request()).usage.input,42);
  assert.equal((await request()).finish,'SAFETY');
  await assert.rejects(request(),/choices/);
});

test('错误的开场参数在请求前拒绝，不写入聊天，日记选材不进入 API 会话列表',async t=>{
  const root=mkdtempSync(join(tmpdir(),'meiju-first-http-'));
  let calls=0;
  const app=await startApp({root,port:0,syncPort:0,callModel:async()=>{calls++; return success();}});
  t.after(async()=>{await app.close();rmSync(root,{recursive:true,force:true});});
  const slot=app.store.list('slot')[0];
  app.store.addDiary(slot.id,topic,'sample');
  const session=createSession(app.store,slot.id,profile,TOOLS);
  const html=await (await fetch(app.url)).text();
  const headers={'X-Agent-Token':html.match(/name="agent-token" content="([^"]+)"/)[1]};
  const url=app.url+'/api/sessions/'+session.id;
  const run=body=>fetch(url+'/run',{method:'POST',headers,body:JSON.stringify(body)});
  for(const bad of [{openingMode:'diary'}, {...diary,work:true},{...instant,diary:true},
      {...instant,retry:true},{...instant,openingMode:'unknown'},{resendReferences:'yes'},
      {manualOpening:'unknown'}, {...diary,manualOpening:'light'}, {manualOpening:'full',work:true},
      {manualOpening:'light',retry:true}, {manualOpening:'light',variant:{}}])
    assert.equal((await run(bad)).status,400);
  assert.equal(calls,0);
  assert.deepEqual(app.store.messages(session.id),[]);
  await (await run(diary)).text();
  assert.equal(calls,1);
  const state=await (await fetch(app.url+'/api/state',{headers})).json();
  assert.equal(state.sessions[0].openingPlan,undefined);
  const detail=await (await fetch(url,{headers})).json();
  assert.equal(detail.openingPlan,undefined);
  assert.equal(detail.hasReferences,false);
  assert.doesNotMatch(JSON.stringify(detail.messages),/公园拍照/);
});
