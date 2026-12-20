import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { reconcile } from '../src/auto-sync.mjs';
import { personaChoices, resolvePersona, tavernCardKey, tavernSettingsKey } from '../src/persona.mjs';
import { createSession } from '../src/prompts.mjs';
import { createTavernSlot, getTavern, listTavernPresets, saveTavernPreset,
  selectTavernPreset, deleteTavernPreset, initializeDesktopPreset } from '../src/tavern-store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-tavern-store-'));
  let store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, reopen() { store.close(); return store = new Store(root); } };
}
const card = {
  spec: 'chara_card_v3', user: '星星', greeting: 1,
  data: { name: '雨', description: '{{char}}认识{{user}}', first_mes: '默认开场',
    alternate_greetings: ['<bot>向<user>问好'], creator_notes: '作者注解',
    extensions: { other: '未识别扩展' }, character_book: { entries: [{ content: '内嵌设定' }] } },
  books: [{ name: '街区', entries: [{ content: '附加设定' }] }]
};
const preset = { name: '短对白', sampling: { temperature: 0.3, apiKey: 'private', max_tokens: 2048 },
  prompts: [{ identifier: 'dialogue', content: '留出回应空间', role: 'system', enabled: false, private: true }] };
function archive(length, boundary) {
  return { character: '雨', user: '星星', rows: Array.from({ length }, (_, floor) => ({
    floor, timestamp: 10000 + floor, role: floor % 2 === 0 ? 'assistant' : 'user', content: '往事第' + floor + '层'
  })), summaries: [], states: [], boundary, lastFloor: length - 1 };
}
const nextSession = (store, slot) => createSession(store,slot.id,{},[]);

test('本机角色卡不占用手机编号，保留可导出数据，宏与开场白只写入对应位置', t => {
  const f = fixture(t), { store } = f;
  const { slot, session } = createTavernSlot(store,card);
  assert.equal(slot.phoneSlot, null);
  assert.equal(store.createSlot().phoneSlot, 1);
  assert.equal(session.personaKey, tavernCardKey);
  assert.equal(session.tavernIdentity, getTavern(store,slot.id).identity);
  const snapshot = JSON.stringify(session.system);
  assert.match(snapshot,/雨认识星星/);
  assert.doesNotMatch(snapshot,/默认开场|作者注解|未识别扩展|内嵌设定|附加设定|问好/);
  assert.deepEqual(store.messages(session.id), [{ role: 'assistant', content: '雨向星星问好' }]);
  const saved = store.exportSave(slot.id), record = saved.data.prompts[tavernCardKey];
  assert.equal(record.spec_version, '3.0');
  assert.deepEqual(record.data.extensions, card.data.extensions);
  assert.deepEqual(record.meiju.books, card.books);
  const reopened = f.reopen();
  assert.equal(reopened.messages(session.id).length, 1);
  assert.deepEqual(reopened.messages(nextSession(reopened,slot).id), []);
  const copy = reopened.importSave(saved);
  assert.notEqual(copy.id,slot.id);
  assert.deepEqual(reopened.exportSave(copy.id), saved);
  assert.deepEqual(reopened.messages(nextSession(reopened,copy).id), reopened.messages(session.id));
});

test('手机整槽识别多张卡与本机预设缺失，保留手动选择、覆盖和自动恢复', t => {
  const { store } = fixture(t);
  const saved = { slotId: 4, data: { gameData: {}, diary: [], prompts: {
    alternate: { data: { name: '另一张卡' } },
    [tavernCardKey]: { data: card.data, meiju: { user: '原称呼', greeting: 1, withBook: false } },
    [tavernSettingsKey]: { user: '当前称呼', presetId: 'phone-only' }
  } } };
  const slot = store.importSave(saved);
  assert.deepEqual(personaChoices(slot).map(p => p.key), ['alternate',tavernCardKey]);
  assert.equal(resolvePersona(slot).key, tavernCardKey);
  const settings = getTavern(store,slot);
  assert.equal(settings.user,'当前称呼');
  assert.equal(settings.withBook,false);
  assert.equal(settings.missingPreset,true);
  assert.equal(settings.preset,null);
  assert.throws(() => store.updatePersona(slot.id,'',null,tavernSettingsKey), /不在此存档/);
  store.updatePersona(slot.id,'',null,'alternate');
  const manual = nextSession(store,slot);
  assert.equal(manual.personaKey,'alternate');
  assert.deepEqual(store.messages(manual.id),[]);
  store.updatePersona(slot.id,'覆盖人设',null,tavernCardKey);
  assert.equal(nextSession(store,slot).personaSource, 'override');
  store.updatePersona(slot.id,'',null,null);
  const restored = nextSession(store,slot);
  assert.equal(store.messages(restored.id)[0].content,'雨向当前称呼问好');
  assert.deepEqual(store.exportSave(slot.id),saved);
});

test('首次迁移沿用最近更新的有效预设，覆盖存档或重启不再重选，默认也能记住', t => {
  const f = fixture(t), { store } = f;
  for (const [i, presetId] of ['first','second','missing'].entries()) {
    if (i < 2) saveTavernPreset(store, presetId, { ...preset, name: presetId });
    const slot = store.createSlot('旧槽位' + i);
    slot.save.data.prompts[tavernSettingsKey] = { presetId, user: '原称呼' + i };
    store.put('slot', { ...slot, updatedAt: 100 + i });
  }
  const before = store.list('slot');
  initializeDesktopPreset(store);
  assert.deepEqual(store.list('slot'), before);
  for (const [i, slot] of before.entries()) {
    assert.equal(getTavern(store, slot).presetId, 'second');
    assert.equal(getTavern(store, slot).user, '原称呼' + i);
  }
  selectTavernPreset(store, before[2].id, 'first');
  assert.deepEqual(store.list('slot'), before);
  store.put('slot', { ...before[1], updatedAt: 500 });
  const after = f.reopen();
  initializeDesktopPreset(after);
  assert.equal(getTavern(after, after.createSlot()).presetId, 'first');
  selectTavernPreset(after, before[0].id, '');
  const reset = f.reopen();
  initializeDesktopPreset(reset);
  assert.ok(reset.list('slot').every(slot => !getTavern(reset, slot).presetId));
});

test('预设库全局启用与恢复默认可嵌套事务，切换槽位和重启保留，不导出采样或密钥', t => {
  const f = fixture(t), { store } = f;
  const { slot, session } = createTavernSlot(store,{ ...card, preset });
  const plain = store.createSlot(), initial = getTavern(store,slot);
  assert.equal(getTavern(store,plain.id).presetId,initial.presetId);
  assert.deepEqual(initial.preset.sampling,{ temperature:0.3, max_tokens:2048 });
  assert.equal(initial.preset.prompts[0].enabled,false);
  assert.doesNotMatch(JSON.stringify(initial.preset),/private|apiKey/);
  assert.doesNotMatch(JSON.stringify(store.exportSave(slot.id)),/temperature|private|apiKey|留出回应空间/);
  store.transaction(() => {
    saveTavernPreset(store,'another',{ ...preset, name:'日常' });
    selectTavernPreset(store,plain.id,'another');
    selectTavernPreset(store,slot.id,'another','新称呼');
  });
  const reopened = f.reopen();
  assert.equal(listTavernPresets(reopened).length,2);
  assert.equal(getTavern(reopened,plain.id).preset.name,'日常');
  const current = getTavern(reopened,slot.id);
  assert.equal(current.user,'新称呼');
  assert.equal(current.identity, session.tavernIdentity);
  assert.deepEqual(reopened.messages(nextSession(reopened,slot).id),[]);
  selectTavernPreset(reopened,plain.id,'');
  assert.deepEqual(reopened.get('slot',plain.id).save.data.prompts,{});
  assert.equal(getTavern(reopened,slot.id).presetId,'');
  selectTavernPreset(reopened,plain.id,'another');
  assert.equal(getTavern(reopened,slot.id).presetId,'another');
  deleteTavernPreset(reopened,'another');
  assert.equal(getTavern(reopened,slot.id).missingPreset,false);
  assert.throws(() => selectTavernPreset(reopened,slot.id,'another'),/预设不存在/);
  selectTavernPreset(reopened,slot.id,'');
  assert.equal(getTavern(reopened,slot.id).missingPreset,false);
  assert.equal(getTavern(reopened,slot.id).presetId,'');
});

test('长档只恢复可编辑尾段，不把原文当作日记或会话系统提示，替换新档后只恢复一次', t => {
  const { store } = fixture(t), history = archive(105,1);
  const { slot, session } = createTavernSlot(store,{ ...card, archive:history });
  const messages = store.messages(session.id);
  assert.equal(messages.length,80);
  assert.equal(messages[0].tavernFloor,25);
  assert.equal(messages[0].timestamp,10025);
  assert.equal(session.tavernEnd,104);
  assert.deepEqual(slot.save.data.diary,[]);
  assert.doesNotMatch(JSON.stringify(session),/往事第/);
  assert.deepEqual(getTavern(store,slot).archive,history);
  const save = store.exportSave(slot.id);
  save.data.prompts[tavernCardKey].meiju.archive = archive(3,12);
  assert.throws(() => store.importSave(save,slot.id),/超出存档/);
  assert.deepEqual(getTavern(store,slot.id).archive,history);
  save.data.prompts[tavernCardKey].meiju.archive = archive(38,33);
  store.importSave(save,slot.id);
  const newChat = nextSession(store,slot);
  assert.notEqual(newChat.tavernIdentity,session.tavernIdentity);
  assert.equal(store.messages(newChat.id)[0].tavernFloor,34);
  assert.deepEqual(store.messages(nextSession(store,slot).id),[]);
  store.deleteSlot(slot.id);
  assert.deepEqual(store.list('tavern_seed'),[]);
});

test('重写导入档切断废弃楼层，取消无副作用，切分支还原边界与各自的回忆报告', t => {
  const f = fixture(t), { store } = f;
  const { slot, session } = createTavernSlot(store,{ ...card, archive:archive(15,14) });
  const id = session.id, original = store.chatView(id);
  assert.equal(original.messages.length,10);
  assert.equal(original.messages[0].tavernReprise,true);
  assert.equal(original.messages[0].tavernFloor,5);
  const oldRecall = { items:[{floor:12}] };
  store.put('session',{ ...session, tavernRecall:oldRecall });
  const input = original.messages[2];
  const edit = () => store.beginChatVariant(id,{ action:'edit', messageId:input.id, text:'改写' });
  const canceled = edit();
  assert.equal(canceled.session.tavernEnd,6);
  assert.equal(canceled.session.tavernRecall,undefined);
  assert.equal(canceled.store.messages(id).at(-1).tavernFloor,undefined);
  assert.equal(canceled.store.messages(id).at(-1).tavernReprise,undefined);
  assert.throws(() => selectTavernPreset(store,slot.id,''),/生成/);
  canceled.rollback();
  assert.equal(store.get('session',id).tavernEnd,14);
  assert.equal(store.list('tavern_seed')[0].end,14);
  const staged = edit();
  staged.store.append(id,{ role:'assistant',content:'新剧情' });
  const newer = staged.commit();
  assert.equal(nextSession(store,slot).tavernEnd,6);
  const reopened = f.reopen();
  const back = reopened.selectChatVariant(id,{messageId:newer.messageId,versionId:input.id});
  assert.equal(reopened.get('session',id).tavernEnd,14);
  assert.deepEqual(reopened.get('session',id).tavernRecall,oldRecall);
  assert.equal(nextSession(reopened,slot).tavernEnd,14);
  reopened.selectChatVariant(id,{messageId:back.messageId,versionId:newer.messageId});
  assert.equal(reopened.get('session',id).tavernRecall,undefined);
  assert.equal(reopened.get('session',id).tavernEnd,6);
  assert.deepEqual(getTavern(reopened,slot).archive,archive(15,14));
});

test('重抽开场白与导入回复，空输入不可编辑但允许重抽下一条', t => {
  const { store } = fixture(t);
  const { session } = createTavernSlot(store,{ ...card, archive:archive(6,-1) });
  const id = session.id;
  const regenerate = index => store.beginChatVariant(id,{ action:'regenerate',messageId:store.chatView(id).messages[index].id });
  const reply = regenerate(2);
  assert.equal(reply.session.tavernEnd,1);
  reply.rollback();
  const opening = regenerate(0);
  assert.equal(opening.session.tavernEnd,-1);
  assert.deepEqual(opening.store.messages(id),[]);
  opening.store.append(id,{ role:'assistant',content:'新开场' });
  opening.commit();
  store.append(id,{role:'user',content:''});
  store.append(id,{role:'assistant',content:'续写'});
  assert.deepEqual(store.chatView(id).messages.map(m=>m.action),['regenerate',null,'regenerate']);
  const next = regenerate(2);
  assert.equal(next.store.messages(id).at(-1).content,'');
  next.rollback();
});

test('相同归档在不同槽位与不同会话独立，手机自动同步跳过未编号的电脑槽位', t => {
  const { store } = fixture(t);
  const { slot, session } = createTavernSlot(store,{ ...card, archive:archive(8,-1) });
  const copy = store.importSave(store.exportSave(slot.id));
  const another = nextSession(store,copy), later = nextSession(store,slot);
  assert.equal(another.tavernIdentity,session.tavernIdentity);
  assert.deepEqual(store.messages(another.id),store.messages(session.id));
  assert.deepEqual(store.messages(later.id),[]);
  const redo = (id, index) => {
    const target = store.chatView(id).messages[index];
    const stage = store.beginChatVariant(id,{ action:'regenerate', messageId:target.id });
    stage.store.append(id,{ role:'assistant',content:'新分支' });
    stage.commit();
  };
  redo(session.id,2);
  store.append(later.id,{ role:'user',content:'独立问题' });
  store.append(later.id,{ role:'assistant',content:'独立回复' });
  redo(later.id,1);
  assert.equal(store.get('session',later.id).tavernEnd,7);
  assert.equal(nextSession(store,slot).tavernEnd,1);
  assert.equal(nextSession(store,copy).tavernEnd,7);
  assert.equal(reconcile(store,1,{},'phone').empty,true);
  const mobile = store.exportSave(copy.id);
  mobile.slotId = 1;
  const synced = reconcile(store,1,{save:mobile},'phone');
  assert.notEqual(synced.slotId,slot.id);
  assert.notEqual(synced.slotId,copy.id);
  const fromPhone = nextSession(store,store.get('slot',synced.slotId));
  assert.equal(store.messages(fromPhone.id).length,8);
  assert.equal(fromPhone.tavernEnd,7);
});

test('无效档案和失败事务不会创建残留槽位、会话或预设', t => {
  const { store } = fixture(t);
  assert.throws(() => createTavernSlot(store,{ ...card, archive:archive(5,10) }),/楼层/);
  assert.throws(() => createTavernSlot(store,{ ...card, greeting:10 }),/开场白/);
  assert.throws(() => createTavernSlot(store,{ ...card, presetId:'missing' }),/预设不存在/);
  store.db.exec("CREATE TRIGGER reject_session BEFORE INSERT ON docs WHEN NEW.kind='session' BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
  assert.throws(() => createTavernSlot(store,{ ...card, preset }),/fixture failure/);
  for (const kind of ['slot','session','tavern_seed','tavern_preset']) assert.deepEqual(store.list(kind),[]);
  assert.equal(store.db.prepare('SELECT count(*) AS c FROM messages').get().c,0);
});

test('修复重复的手机槽位时保留已接续的原档与检索边界', t => {
  const { store } = fixture(t);
  const first = store.importSave({slotId:1,data:{gameData:{version:'1',progress:10},prompts:{}}});
  const { slot, session } = createTavernSlot(store,{ ...card, archive:archive(5,-1) });
  const target = store.chatView(session.id).messages[2];
  const branch = store.beginChatVariant(session.id,{action:'regenerate',messageId:target.id});
  branch.store.append(session.id,{role:'assistant',content:'新情节'});
  branch.commit();
  store.put('slot',{ ...slot, phoneSlot:1, save:{...slot.save,slotId:1}, importedAt:first.importedAt+100 });
  assert.equal(store.repairSlotDuplicates().merged,1);
  assert.equal(store.get('session',session.id).slotId,first.id);
  const next = nextSession(store,first);
  assert.equal(next.tavernEnd,1);
  assert.deepEqual(store.messages(next.id),[]);
});
