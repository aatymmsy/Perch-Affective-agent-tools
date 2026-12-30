import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readdirSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store,phoneSlotNumber,id } from '../src/store.mjs';
import { startApp } from '../src/server.mjs';
import { createSession } from '../src/prompts.mjs';
import { reconcile } from '../src/auto-sync.mjs';
const fixture=(n,name='旧人设',diary=[])=>({version:'1.0.0',slotId:n,unknown:{kept:true},data:{gameData:{version:'1.0.0',characterStats:{affection:100},playerProgress:{coins:9},characterSystemData:{},timeSystem:{currentDay:2},inventory:{},shopSystem:{}},prompts:{'sister-high':{data:{name,description:name}}},diary}});
function setup(t){const root=mkdtempSync(join(tmpdir(),'perch-slot-import-')),store=new Store(root);t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});return {root,store};}

test('重复导入按数字槽位更新同一 UUID，新人设生效；其他槽位、会话快照与备份保留',t=>{
  const {root,store}=setup(t), original=store.importSave(fixture(5)),other=store.importSave(fixture(6));
  const session=createSession(store,original.id,{},[]), sessionBefore=store.get('session',session.id);store.append(session.id,{role:'user',content:'原消息'});
  store.updatePersona(original.id,'旧桌面覆盖');const updated=fixture(5,'新的人设');
  const result=store.importSave(updated);
  assert.equal(result.id,original.id);assert.equal(result.phoneSlot,5);assert.equal(store.list('slot').length,2);
  assert.deepEqual(store.get('slot',original.id).save,updated);assert.deepEqual(store.get('slot',other.id),other);
  assert.equal(result.persona,'');assert.equal(result.personaKey,null);
  assert.deepEqual(store.get('session',session.id),sessionBefore);assert.equal(store.messages(session.id)[0].content,'原消息');
  assert.match(createSession(store,original.id,{},[]).system[3].content,/新的人设/);
  const backups=readdirSync(join(root,'backups')).filter(p=>p.endsWith('.json')).map(p=>JSON.parse(readFileSync(join(root,'backups',p))));
  assert(backups.some(b=>b.reason==='before-import'&&b.slot.persona==='旧桌面覆盖'));
  const remote=reconcile(store,5,{save:updated,remoteId:original.id,baseRevision:result.revision},'paired-phone');
  assert.equal(remote.slotId,original.id);assert.equal(remote.save.slotId,5);
});

test('槽位匹配看数字而非名称；不接受错位覆盖或生成中的导入',t=>{
  const {store}=setup(t), a=store.importSave(fixture(5)),b=store.importSave(fixture(6));
  store.put('slot',{...a,name:'同名'});store.put('slot',{...b,name:'同名'});
  assert.equal(store.importSave(fixture(5,'更新')).id,a.id);
  const before=structuredClone(store.list('slot'));
  assert.throws(()=>store.importSave(fixture(5),b.id),/槽位号与目标不一致/);
  assert.deepEqual(store.list('slot'),before);
  store.put('session',{id:id(),slotId:a.id,status:'running'});
  assert.throws(()=>store.importSave(fixture(5)),/生成中的会话/);
  assert.deepEqual(store.list('slot'),before);
});

test('旧副本修复保留最早 UUID、最新人设、独有日记与聊天；旧 UUID 可解析，空空间解除绑定，重复执行幂等',t=>{
  const {root,store}=setup(t),placeholder=store.createSlot('本地聊天'),one=store.importSave(fixture(5,'最初',[{content:'旧端独有',timestamp:1}]));
  const duplicate={...one,id:id(),save:fixture(5,'最后导入',[{content:'新端独有',timestamp:2}]),updatedAt:one.updatedAt+1000,importedAt:one.importedAt+1000};store.put('slot',duplicate);
  const empty=store.createSlot('另一空空间');store.put('slot',{...empty,phoneSlot:1,save:{...empty.save,slotId:1}});
  const session=createSession(store,duplicate.id,{},[]), prefix=session.prefixHash;store.append(session.id,{role:'assistant',content:'原回答'});
  store.put('memory',{id:'m1',slotId:duplicate.id,sourceKey:'chat:x',content:'角色：约定旅行',kind:'event',timestamp:1});
  store.put('memory_tombstone',{id:`${duplicate.id}:forgotten`,timestamp:8});
  const report=store.repairSlotDuplicates();assert.equal(report.merged,1);assert.equal(report.detached,1);
  assert.equal(store.list('slot').filter(s=>phoneSlotNumber(s)===5).length,1);
  const active=store.get('slot',one.id);assert.equal(active.save.data.prompts['sister-high'].data.name,'最后导入');
  assert.deepEqual(active.save.data.diary.map(d=>d.content),['旧端独有','新端独有']);
  assert.equal(store.get('session',session.id).slotId,one.id);assert.equal(store.get('session',session.id).prefixHash,prefix);
  assert.deepEqual(store.messages(session.id),[{role:'assistant',content:'原回答'}]);
  assert.equal(store.get('memory','m1').slotId,one.id);assert.equal(store.get('memory_tombstone',`${one.id}:forgotten`).timestamp,8);
  assert.deepEqual(store.get('slot_archive',duplicate.id).slot,duplicate);
  assert.equal(store.get('slot',duplicate.id).id,one.id);assert.equal(createSession(store,duplicate.id,{},[]).slotId,one.id);
  assert.equal(phoneSlotNumber(store.get('slot',empty.id)),null);assert.equal(phoneSlotNumber(store.get('slot',placeholder.id)),1);
  assert(readdirSync(join(root,'backups')).some(p=>p.endsWith('.sqlite')));
  assert.deepEqual(store.repairSlotDuplicates(),{merged:0,detached:0});
  assert.equal(store.importSave(fixture(5,'再次更新')).id,one.id);
});

test('HTTP 重导入保持唯一同步目标、原配对与会话，新建会话读取新人设',async t=>{
  const root=mkdtempSync(join(tmpdir(),'perch-slot-http-')),app=await startApp({root,port:0,syncPort:0});
  t.after(async()=>{await app.close();rmSync(root,{recursive:true,force:true});});
  const csrf=(await(await fetch(app.url)).text()).match(/name="agent-token" content="([^"]+)"/)[1];
  const api=async(path,body)=>{const r=await fetch(app.url+'/api'+path,{method:body===undefined?'GET':'POST',headers:{'X-Agent-Token':csrf},...(body===undefined?{}:{body:JSON.stringify(body)})});assert.equal(r.status,200);return r.json();};
  const first=await api('/import',{save:fixture(5)}),session=await api('/sessions',{slotId:first.id});
  await app.sync.start(0);const lan=`http://127.0.0.1:${app.sync.port}`;
  const paired=await(await fetch(lan+'/v1/pair',{method:'POST',body:JSON.stringify({code:app.sync.pin.code})})).json();
  const second=await api('/import',{save:fixture(5,'HTTP 新人设')});
  assert.equal(second.id,first.id);assert.equal(second.replaced,true);assert.equal(second.phoneSlot,5);
  const slots=await(await fetch(lan+'/v1/slots',{headers:{Authorization:`Bearer ${paired.token}`}})).json();
  assert.equal(slots.filter(s=>s.phoneSlot===5).length,1);assert.equal(slots.find(s=>s.phoneSlot===5).id,first.id);
  assert.equal((await api('/state')).sessions.find(s=>s.id===session.id).slotId,first.id);
  assert.match((await api('/sessions',{slotId:first.id})).system[3].content,/HTTP 新人设/);
});

test('非标准编号、没有编号和不完整的 JSON 不覆盖同号手机游戏存档',async t=>{
  const {store}=setup(t),original=store.importSave(fixture(5));
  const {importJSON}=await import('../src/json-import.mjs');
  const ids=new Set();
  for(const save of [fixture('5'),fixture(11),fixture(undefined),
    {slotId:5,data:{gameData:{version:'1.0.0'},diary:['单独日记']}},
    {slotId:5,prompts:{主角:'长人设'.repeat(34000)}}]){
    const {id,phoneSlot,replaced}=importJSON(store,{save,filename:'外部文件.json'},{},[]);
    assert.equal(phoneSlot,null);
    assert.equal(replaced,false);
    ids.add(id);
  }
  assert.equal(ids.size,5);
  assert.deepEqual(store.get('slot',original.id),original);
  assert.throws(()=>importJSON(store,{save:'{"not_json":}'}, {},[]),/JSON 语法/);
  assert.throws(()=>importJSON(store,{save:{unknown:1}}, {},[]),/角色卡字段/);
  assert.equal(store.list('slot').length,6);
});

test('通用 JSON 导入识别角色卡、单条或嵌套聊天、JSONL，聊天可以独立使用',async t=>{
  const {store}=setup(t);
  const {importJSON}=await import('../src/json-import.mjs');
  const {getTavern}=await import('../src/tavern-store.mjs');
  const add=save=>importJSON(store,{save,filename:'新聊天.json'},{},[]);
  const card=add({角色卡:{角色名:'小青',人设:'青色',开场白:'早呀'}});
  assert.equal(card.kind,'card');
  assert.equal(getTavern(store,card.id).data.description,'青色');
  for (const save of [
      [{isUser:false,text:'你好'}],{角色:'助手',内容:'你好'},
      {data:{history:[{from:'human',value:'早'},{from:'gpt',value:'你好'}]}},
      '\uFEFF{"messages":[{"role":"model","parts":[{"text":"你好"}]}]}',
      '{"character_name":"小冬"}\n{"is_user":false,"mes":"你好"}',
      {character:{name:'小秋',description:'秋日'},chat:[{author:{role:'assistant'},content:[{type:'text',text:'你好'}]}]}
  ]){
    const result=add(save);
    assert.equal(result.kind,'chat');
    const tavern=getTavern(store,result.id);
    assert.equal(tavern.archive.rows.at(-1).content,'你好');
    if (save.character) assert.equal(tavern.data.description,'秋日');
    assert.ok(store.get('session',result.sessionId));
  }
  assert.equal(store.list('slot').length,7);
});
