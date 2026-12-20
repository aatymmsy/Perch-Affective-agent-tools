import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Agent, DIARY_REQUEST } from '../src/agent.mjs';
import { createSession, requestMessages } from '../src/prompts.mjs';
import { tavernCardKey } from '../src/persona.mjs';
import { historyIndex, getHistory, mergeHistory, resumeHistory, phoneHistorySummaries } from '../src/chat-history.mjs';

const config = {model:'本机模型',baseURL:'http://example.invalid/v1',workspace:'本机私有目录',
  historyChars:12000,maxContextChars:400000,permissions:'ask',apiKey:'密钥不应出现'};
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZfGkAAAAASUVORK5CYII=';
const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const mobile = (more={}) => ({id:'mobile_1797177292639_abcdefg',time:1797177292639,character:'阿雨',
  open:true,diarySaved:false,revision:'m10',count:2,title:'海边',excerpt:'潮水退了',
  messages:[{role:'user',text:'看海',image:gif},{role:'assistant',text:'潮水退了'}],...more});
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'meiju-history-'));
  let store = new Store(root);
  const slot = store.createSlot('我的空间',{prompts:{card:{data:{name:'南舟',description:'人设私密资料'}}}});
  const another = store.createSlot('其他');
  t.after(()=> {store.close();rmSync(root,{recursive:true,force:true});});
  return {store,slot,another,reopen(){store.close();return store = new Store(root);}};
}

test('老槽位从 save.slotId 识别手机编号，左栏仅返回同一份索引的摘要', t => {
  const {store,slot} = fixture(t);
  const {phoneSlot, ...legacy} = slot;
  store.put('slot',legacy);
  assert.throws(()=>mergeHistory(store,slot.id,[mobile({slot:phoneSlot+1})]),/槽位/);
  const record = mobile({slot:phoneSlot});
  const changes = [];
  const unsubscribe = store.subscribe(change=>changes.push(change));
  assert.equal(mergeHistory(store,slot.id,[record]),1);
  assert.equal(mergeHistory(store,slot.id,[record]),0);
  unsubscribe();
  assert.deepEqual(changes,[{kind:'chat_history_index',id:slot.id}]);
  assert.deepEqual(phoneHistorySummaries(store),[{
    slotId:slot.id,id:record.id,title:record.title,time:record.time,count:2,open:true,diarySaved:false
  }]);
  assert.equal(store.list('session').length,0);
});

test('手机快照幂等导入，消息只在详情读取，跨槽隔离，整槽删除后复用编号无残留', t => {
  const f = fixture(t), {store,slot,another} = f;
  const record = mobile({open:false,diarySaved:true,settings:{apiKey:'不能传出去'},messages:[
    {role:'user',text:'看海',image:gif,modelContent:'隐藏的图片识别'},
    {role:'assistant',text:'<think>内部</think>潮水退了<记忆>私密</记忆>',reasoning:'不可见'}]});
  const before = store.syncSnapshot(slot.id);
  assert.equal(mergeHistory(store,slot.id,[record,record]),1);
  assert.equal(store.list('session').length,0);
  assert.deepEqual(store.syncSnapshot(slot.id),before);
  assert.deepEqual(historyIndex(store,another.id),[]);
  assert.equal(getHistory(store,another.id,record.id),null);
  const db=f.reopen();
  const list=historyIndex(db,slot.id);
  assert.equal(list.length,1); assert.equal(list[0].diaryId,record.id);
  assert.ok(!('messages' in list[0]));
  assert.doesNotMatch(JSON.stringify(list),/base64|私密|内部/);
  assert.deepEqual(getHistory(db,slot.id,record.id),{...list[0],messages:mobile().messages});
  assert.equal(mergeHistory(db,slot.id,[mobile({time:record.time+2,revision:'m13'})]),0);
  assert.throws(()=>resumeHistory(db,slot.id,record.id,config,[]), /已结束/);
  const session=createSession(db,slot.id,config,[]);
  assert.doesNotMatch(JSON.stringify(requestMessages(db,session)),/潮水退了/);
  db.deleteSlot(slot.id);
  assert.equal(db.list('chat_history_messages').length,0);
  assert.equal(db.list('chat_history_index').length,0);
  assert.deepEqual(historyIndex(db,db.createSlot('重建').id),[]);
});

test('只接受明文消息和允许的图片，混合批次失败不落半条记录', t => {
  const {store,slot,another} = fixture(t);
  for (const patch of [{slotId:another.id},{slot:another.phoneSlot},{id:'../路径'},{time:-10},{count:3},
    {diarySaved:true},{tavernEnd:-9},{revision:{}},
    ...[{role:'system',text:'秘密'},{role:'user',text:'',image:'https://example.invalid/a.png'},
       {role:'user',text:'',image:'data:image/svg+xml;base64,AAAA'}, {role:'user',text:''},
       {role:'user',text:'',image:'data:image/gif;base64,AAAA'}].map(row=>({count:1,messages:[row]}))]) {
    assert.throws(()=>mergeHistory(store,slot.id,[mobile(),mobile({id:'mobile_2222_another',...patch})]));
    assert.deepEqual(historyIndex(store,slot.id),[]);
  }
});

test('选中分支的实际发言可同步，排除提示、工具与日记，将 PC 的 diary.id 留给手机去重', async t => {
  const {store,slot,another} = fixture(t), s=createSession(store,slot.id,config,[]);
  store.append(s.id,{role:'system',content:'本地指令'});
  store.append(s.id,{role:'user',content:globalThis.MeijuConversationStarter.request});
  store.append(s.id,{role:'assistant',content:'早上好'});
  store.append(s.id,{role:'user',content:'旧分支'});
  store.append(s.id,{role:'assistant',content:'被舍弃'});
  const target=store.chatView(s.id).messages[3];
  const stage=store.beginChatVariant(s.id,{action:'edit',messageId:target.id,text:'新分支'});
  assert.deepEqual(historyIndex(store,slot.id),[]);
  stage.store.append(s.id,{role:'assistant',content:'<ta_plan>隐藏</ta_plan><ta_zh>真好。</ta_zh>'});
  stage.commit();
  store.append(s.id,{role:'user',content:''});
  store.append(s.id,{role:'assistant',content:'<analysis>内部</analysis>继续<记忆>未展示</记忆>',reasoning:'不发送'});
  store.append(s.id,{role:'assistant',content:'工具说明',tool_calls:[{id:'a'}]});
  store.append(s.id,{role:'tool',content:'工具输出',tool_call_id:'a'});
  store.append(s.id,{role:'user',content:'这是文件工具读取的图片内容'});
  store.append(s.id,{role:'user',content:'上条回复因输出长度限制中断。'});
  store.append(s.id,{role:'user',content:[{type:'text',text:'照片'},{type:'image_url',image_url:{url:png}}]});
  store.append(s.id,{role:'assistant',content:'嗯！'});
  const active=getHistory(store,slot.id,s.id);
  assert.equal(active.open,true);
  assert.equal(active.character,'南舟');
  assert.deepEqual(active.messages.map(row=>row.text),['早上好','新分支','<ta_zh>真好。</ta_zh>','继续','照片','嗯！']);
  assert.equal(active.messages.at(-2).image,png);
  assert.doesNotMatch(JSON.stringify(active),/本机模型|人设私密|本地指令|工具|未展示|不发送|隐藏|密钥/);
  assert.deepEqual(resumeHistory(store,slot.id,s.id,config,[],active.revision),{id:s.id});
  assert.equal(getHistory(store,another.id,s.id),null);
  const diary=store.addDiary(slot.id,'日记内容',s.id);
  store.append(s.id,{role:'user',content:DIARY_REQUEST});
  store.append(s.id,{role:'assistant',content:'日记内容'});
  store.put('session',{...s,closed:true});
  const ended=getHistory(store,slot.id,s.id);
  assert.equal(ended.open,false); assert.equal(ended.diarySaved,true);
  assert.notEqual(ended.revision,active.revision); assert.equal(ended.diaryId,diary.id);
  assert.equal(ended.time,diary.timestamp); assert.deepEqual(ended.messages,active.messages);
  assert.equal(mergeHistory(store,slot.id,[active]),0);
  mergeHistory(store,slot.id,[mobile({open:false,diarySaved:true,diaryId:diary.id})]);
  assert.equal(historyIndex(store,slot.id).length,1);
  const agent=new Agent(store,()=>'',async()=>{throw new Error('不应发请求');});
  await agent.remove(s.id);
  assert.equal(store.list('chat_history_cache').length,0);
  await agent.close();
});

test('工作、临时和忙碌会话隔离，混合会话仅导出普通聊天', t => {
  const {store,slot}=fixture(t);
  const s=createSession(store,slot.id,config,[]);
  store.append(s.id,{role:'user',content:'工作输入'});
  const startMessageId=store.lastChatMessageId(s.id);
  store.put('work_event',{id:'event',phase:'start',startMessageId,sessionId:s.id});
  store.append(s.id,{role:'assistant',content:'工作结果'});
  assert.deepEqual(historyIndex(store,slot.id),[]);
  store.append(s.id,{role:'user',content:'普通交流'});
  store.append(s.id,{role:'assistant',content:'普通回复'});
  const [meta]=historyIndex(store,slot.id);
  assert.equal(meta.count,2);
  const records=store.chatBranches.records;
  try {
    store.chatBranches.records=()=>{throw new Error('重复列出索引不应再读取原文');};
    assert.deepEqual(historyIndex(store,slot.id),[meta]);
  } finally { store.chatBranches.records=records; }
  assert.deepEqual(getHistory(store,slot.id,s.id).messages.map(r=>r.text),['普通交流','普通回复']);
  for (const patch of [{status:'running'},{pendingDiary:true},{pendingWork:{}},{temporary:true}]){
    store.put('session',{...s,...patch});
    assert.deepEqual(historyIndex(store,slot.id),[]);
    assert.equal(getHistory(store,slot.id,s.id),null);
  }
});

test('换设备继续只建一次本机副本，新发言独立成支，旧版本不可回滚，结束后不被重开', t => {
  const f=fixture(t), {store,slot}=f;
  const initial=mobile();
  mergeHistory(store,slot.id,[initial]);
  const resume=revision=>resumeHistory(store,slot.id,initial.id,config,[],revision);
  assert.throws(()=>resume('过期'), /已更新/);
  const branch=resume(initial.revision);
  assert.notEqual(branch.id,initial.id);
  assert.equal(resume().id,branch.id);
  const session=store.get('session',branch.id);
  assert.equal(session.originId,initial.id);assert.equal(session.profile.model,config.model);
  assert.equal(store.messages(branch.id)[0].content[1].image_url.url,gif);
  assert.equal(historyIndex(store,slot.id).length,1);
  store.append(branch.id,{role:'user',content:'这是 PC 新消息'});
  const both=historyIndex(store,slot.id);
  assert.equal(both.length,2);
  const changed=mobile({revision:'m12',time:initial.time+30,messages:[...initial.messages,{role:'user',text:'手机的新消息'}],count:3});
  assert.equal(mergeHistory(store,slot.id,[changed]),1);
  assert.equal(mergeHistory(store,slot.id,[initial]),0);
  assert.throws(()=>resume(initial.revision),/已更新/);
  assert.equal(getHistory(store,slot.id,branch.id).messages.at(-1).text,'这是 PC 新消息');
  assert.equal(getHistory(store,slot.id,initial.id).messages.at(-1).text,'手机的新消息');
  const later=resume(changed.revision);
  assert.notEqual(later.id,branch.id);
  assert.equal(resume().id,later.id);
  assert.equal(historyIndex(store,slot.id).length,2);
  const db=f.reopen();
  assert.equal(resumeHistory(db,slot.id,initial.id,config,[]).id,later.id);
  assert.equal(mergeHistory(db,slot.id,[{...changed,open:false,revision:'end-m12',diarySaved:true}]),1);
  assert.equal(mergeHistory(db,slot.id,[changed]),0);
  assert.throws(()=>resumeHistory(db,slot.id,initial.id,config,[]),/已结束/);
});

test('酒馆恢复保留楼层与检索边界，首次创建不会重复播种开场', t => {
  const {store}=fixture(t);
  const data={name:'小舟',description:'海边',first_mes:'不要重复的问候'};
  const archive={character:'小舟',rows:[0,1,2,3].map(floor=>({role:'assistant',floor,content:'旧消息'+floor})),summaries:[],states:[],lastFloor:3,boundary:1};
  const slot=store.createSlot('卡片',{prompts:{[tavernCardKey]:{spec:'chara_card_v2',data,meiju:{archive}}}});
  const source=mobile({tavernEnd:1,messages:[
    {role:'assistant',text:'旧消息1',tavernFloor:1,tavernReprise:true},
    {role:'user',text:'改写的后续'}]});
  mergeHistory(store,slot.id,[source]);
  const {id}=resumeHistory(store,slot.id,source.id,config,[]);
  assert.deepEqual(store.messages(id),[{role:'assistant',content:'旧消息1',tavernFloor:1,tavernReprise:true},
    {role:'user',content:'改写的后续'}]);
  assert.equal(store.get('session',id).tavernEnd,1);
  assert.equal(historyIndex(store,slot.id).length,1);
  const s=createSession(store,slot.id,config,[]);
  assert.equal(s.tavernEnd,1);assert.deepEqual(store.messages(s.id),[]);
});

test('接着聊后真实 Agent 链路只携带所选历史，以本机配置发送和写日记，源会话独立',async t=>{
  const {store,slot}=fixture(t);
  const source=mobile({messages:[{role:'user',text:'想去岛上走走。'}, {role:'assistant',text:'我们走吧。'}],
    profile:{model:'外部模型',apiKey:'外部令牌'},system:[{role:'system',content:'外来指令'}]});
  mergeHistory(store,slot.id,[source]);
  const {id}=resumeHistory(store,slot.id,source.id,config,[]);
  const sent=[];
  const agent=new Agent(store,()=>'',async(profile,key,messages)=>{
    assert.equal(profile.model,config.model);
    sent.push(messages);
    return {message:{content:sent.length===1?'看见了一座灯塔。':'今天结伴去海岛。'},usage:{},finish:'stop'};
  });
  t.after(()=>agent.close());
  await agent.run(id,'走到哪里了？');
  assert.deepEqual(sent[0].filter(row=>row.role!=='system').map(row=>row.content),
    ['想去岛上走走。','我们走吧。','走到哪里了？']);
  assert.doesNotMatch(JSON.stringify(sent),/外部模型|外来指令|外部令牌/);
  const open=getHistory(store,slot.id,id);
  assert.equal(open.count,4);
  assert.equal(open.originId,source.id);
  const original=getHistory(store,slot.id,source.id);
  await agent.run(id,DIARY_REQUEST,()=>{},{diary:true});
  const closed=getHistory(store,slot.id,id);
  assert.equal(closed.open,false);
  assert.equal(closed.diaryId,store.get('slot',slot.id).save.data.diary[0].diaryId);
  assert.deepEqual(closed.messages,open.messages);
  assert.deepEqual(getHistory(store,slot.id,source.id),original);
});
