import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {updatePhoneOverride,profileForPhone} from '../src/chat-spaces.mjs';
import {SyncService} from '../src/sync.mjs';
import {diaryCheckpoint,diaryEntries,diaryFingerprint,exchangeDiarySummary} from '../src/diary-summary.mjs';

const gameData = {version:'1.0.0', characterStats:{affection:1}, playerProgress:{coins:1},
  characterSystemData:{}, timeSystem:{}, inventory:{}, shopSystem:{}};
const rows = Array.from({length:60},(_,i)=>({diaryId:i ? String(i) : undefined, timestamp:1700000000000+i,
  source:'本机',date:'12月',author:'作者',content:'活动 '+(i+1)}));
const snapshot = (slot,count,text,later=[]) => ({
  count,later,text,fingerprint:diaryFingerprint(diaryEntries(slot),later.length ? later.at(-1)+20 : count)
});

function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'summary-sync-')), store=new Store(root);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const slot=store.importSave({slotId:1,data:{gameData,prompts:{},diary:rows}});
  const space=store.importSave({data:{gameData:{version:'1.0.0'},diary:rows,prompts:{}}},null,'',{independent:true});
  const put=(slot,checkpoint)=>store.put('diary_summary',{id:slot.id,slotId:slot.id,...checkpoint});
  return {store,slot,space,put};
}

test('相同日记不能跨空间套用，历史改动、覆盖交叉和同覆盖异文均保留本端摘要',t=>{
  const {store,slot,space,put}=setup(t);
  const old=put(slot,snapshot(slot,20,'近期摘要',[40]));
  const saved=put(space,snapshot(space,20,'独立摘要'));
  const attempt=(target,checkpoint,offer={})=>{
    const merged={slotId:target.id,revision:target.revision};
    exchangeDiarySummary(store,'server',merged,{slotId:target.id,diary:rows,
      diarySummary:{version:1,number:null,serverId:'server',slotId:slot.id,checkpoint,...offer}});
    return merged.diarySummary;
  };
  const longer=snapshot(slot,60,'完整摘要');
  assert.equal(attempt(space,longer),undefined);
  assert.equal(attempt(slot,longer,{serverId:'other'}),undefined);
  assert.equal(attempt(slot,longer,{number:1}),undefined);
  assert.equal(attempt(slot,{...longer,fingerprint:'edited'}).action,'stale');
  assert.equal(attempt(slot,{...longer,later:[10]}).action,'stale');
  assert.equal(attempt(slot,{...longer,text:'x'.repeat(2401)}).action,'stale');
  assert.equal(attempt(slot,snapshot(slot,40,'旧摘要')).action,'conflict');
  assert.equal(attempt(slot,snapshot(slot,20,'另一份',[40])).action,'conflict');
  assert.deepEqual(diaryCheckpoint(store,slot.id),old);
  assert.deepEqual(diaryCheckpoint(store,space.id),saved);
  assert.equal(attempt(slot,longer).action,'toPC');
  assert.equal(attempt(slot,longer).action,'unchanged');
  assert.equal(attempt(slot,old).action,'toPhone');
});

function temporaryStore(t) {
  const root=mkdtempSync(join(tmpdir(),'meiju-role-')), store=new Store(root);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  return store;
}
test('独立空间不改变原卡，拒绝错槽、过期和双端并改，支持清空覆盖',t=>{
  const store=temporaryStore(t),slot=store.createSlot('书屋',{localOnly:true,prompts:{'meiju-tavern-card-v1':{data:{name:'梨',description:'原始人设'}}}});
  const first={slotId:slot.id,serverId:'pc',number:null,override:'手机版',base:'',baseRevision:slot.revision};
  const apply=body=>updatePhoneOverride(store,'pc',body);
  assert.throws(()=>apply({...first,number:1}));
  const result=apply(first);
  assert.equal(result.profile.card.data.description,'原始人设');
  assert.throws(()=>apply(first));
  assert.throws(()=>apply({...first,baseRevision:result.revision,override:'有冲突'}));
  assert.equal(apply({...first,baseRevision:result.revision,base:first.override,override:''}).override,'');
  assert.deepEqual(store.get('slot',slot.id).save,slot.save);
});

test('配对后可通过实际手机同步接口传回长文本，未配对不写入',async t=>{
  const store=temporaryStore(t),sync=new SyncService(store);
  const slot=store.importSave({version:'1.0.0',slotId:1,data:{gameData:{version:'1.0.0',characterStats:{affection:3},playerProgress:{coins:1},characterSystemData:{},timeSystem:{},inventory:{},shopSystem:{}},prompts:{},diary:[]}});
  await sync.start(0);
  try {
    const post=(path,body,token='')=>fetch('http://127.0.0.1:'+sync.port+'/v1/'+path,{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify(body)});
    const {token,serverId}=await (await post('pair',{code:sync.info().pairingCode})).json();
    const body={slotId:slot.id,number:1,serverId,base:'',baseRevision:slot.revision,override:'长人设'.repeat(42000)};
    assert.equal((await post('role-override',body)).status,401);
    assert.equal((await post('role-override',body,token)).status,200);
    assert.equal(profileForPhone(store.get('slot',slot.id)).override,body.override);
  } finally {await sync.stop();}
});
