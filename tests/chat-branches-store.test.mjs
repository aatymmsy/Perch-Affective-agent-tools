import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-branches-')), store = new Store(root);
  const slot = store.createSlot(), session = { id: 'session', slotId: slot.id, status: 'idle', closed: false, contextCut: 12, profile: { model: 'fixture' }, system: [{ role: 'system', content: 'fixed snapshot' }] };
  store.put('session', session);
  const messages = [{ role: 'user', content: 'first', extra: { preserved: true } }, { role: 'assistant', content: 'reply one', reasoning_content: 'original metadata' }, { role: 'user', content: 'second' }, { role: 'assistant', content: 'reply two' }];
  for (const message of messages) store.append(session.id, message);
  store.usage(session.id, { prompt: 10 });
  let current = store;
  t.after(() => { current.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store, session, slot, messages, reopen() { current.close(); current = new Store(root); return current; } };
}
function begin(store, action, index, text = 'edited') {
  const view = store.chatView('session');
  return store.beginChatVariant('session', { action, messageId: view.messages[index].id, expectedRevision: view.revision, text });
}
function publish(stage, content = 'new reply') { stage.store.append('session', { role: 'assistant', content }); stage.store.put('session', { ...stage.session, status: 'idle', error: null }); return stage.commit(); }

test('legacy payload and stable message IDs survive branch metadata, staging and restart', t => {
  const f = fixture(t), original = f.store.chatView('session');
  assert.deepEqual(f.store.messages('session'), f.messages);
  assert.deepEqual(original.messages.map(row => row.action), ['edit', 'regenerate', 'edit', 'regenerate']);
  const stage = begin(f.store, 'regenerate', 1);
  assert.equal(stage.session.contextCut, 0);
  assert.deepEqual(stage.store.messages('session'), f.messages.slice(0, 1));
  assert.deepEqual(f.store.messages('session'), f.messages);
  stage.rollback();
  assert.equal(f.store.hasChatBranches('session'), false);
  const reopened = f.reopen();
  assert.deepEqual(reopened.messages('session'), f.messages);
  assert.deepEqual(reopened.chatView('session').messages.map(row => row.id), original.messages.map(row => row.id));
  assert.deepEqual(reopened.get('session', 'session'), f.session);
});

test('atomic commit, local version selection, continuation and restart preserve both tails and version order', t => {
  const f = fixture(t), old = f.store.chatView('session'), stage = begin(f.store, 'regenerate', 1);
  stage.store.usage('session', { prompt: 20 });
  const next = publish(stage);
  assert.deepEqual(f.store.messages('session').map(row => row.content), ['first', 'new reply']);
  assert.equal(f.store.hasChatBranches('session'), true);
  assert.deepEqual(f.store.usages('session'), [{ prompt: 10 }, { prompt: 20 }]);
  assert.deepEqual(f.store.db.prepare('SELECT json FROM messages ORDER BY seq').all().map(row => JSON.parse(row.json)), f.messages);
  f.store.append('session', { role: 'user', content: 'new tail' });
  f.store.append('session', { role: 'assistant', content: 'new tail reply' });
  const back = f.store.selectChatVariant('session', { messageId: next.messageId, versionId: old.messages[1].id, expectedRevision: f.store.chatView('session').revision });
  assert.deepEqual(f.store.messages('session'), f.messages);
  assert.deepEqual(f.store.usages('session'), [{ prompt: 10 }]);
  assert.equal(back.messages[1].variants.index, 0);
  const versions = back.messages[1].variants.versions.map(row => row.id);
  assert.deepEqual(versions, [old.messages[1].id, next.messageId]);
  const forward = f.store.selectChatVariant('session', { messageId: back.messageId, versionId: next.messageId, expectedRevision: back.revision });
  assert.equal(forward.messages[1].variants.index, 1);
  assert.deepEqual(forward.messages[1].variants.versions.map(row => row.id), versions);
  const reopened = f.reopen();
  assert.deepEqual(reopened.messages('session').map(row => row.content), ['first', 'new reply', 'new tail', 'new tail reply']);
  assert.equal(reopened.chatView('session').messages[1].variants.count, 2);
});

test('rollback drops draft messages, usage and session changes, closes the stage and releases locks', t => {
  const f = fixture(t), stage = begin(f.store, 'edit', 0);
  stage.store.append('session', { role: 'assistant', content: 'unpublished' });
  stage.store.usage('session', { prompt: 999 });
  stage.store.put('session', { ...stage.session, title: 'unpublished title', status: 'running' });
  assert.throws(() => begin(f.store, 'edit', 0), /正在运行/);
  assert.throws(() => f.store.selectChatVariant('session', { messageId: 'missing', versionId: 'missing' }), /正在运行/);
  assert.throws(() => f.store.append('session', { role: 'user', content: 'racing write' }), /新版本/);
  stage.rollback();
  assert.deepEqual(f.store.messages('session'), f.messages);
  assert.deepEqual(f.store.usages('session'), [{ prompt: 10 }]);
  assert.deepEqual(f.store.get('session', 'session'), f.session);
  assert.throws(() => stage.store.append('session', { role: 'assistant', content: 'late' }), /已结束/);
  assert.throws(() => stage.commit(), /已结束/);
  begin(f.store, 'edit', 0).rollback();
});

test('failed SQLite publication rolls back every new node and leaves the old head usable', t => {
  const f = fixture(t), stage = begin(f.store, 'edit', 0), before = f.store.chatView('session');
  f.store.db.exec("CREATE TRIGGER reject_branch BEFORE INSERT ON chat_branches WHEN NEW.parent_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture disk failure'); END;");
  assert.throws(() => publish(stage), /fixture disk failure/);
  assert.deepEqual(f.store.messages('session'), f.messages);
  assert.equal(f.store.chatView('session').revision, before.revision);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM chat_nodes').get().n, 4);
  assert.equal(f.store.hasActiveChatStage('session'), false);
  assert.equal(f.store.hasChatBranches('session'), false);
});

test('stale requests and competing connection revision changes cannot publish a late result', t => {
  const f = fixture(t), view = f.store.chatView('session');
  assert.throws(() => f.store.beginChatVariant('session', { action: 'edit', messageId: view.messages[0].id, text: 'x', expectedRevision: view.revision - 1 }), /版本已变化/);
  const stage = begin(f.store, 'regenerate', 1), other = new DatabaseSync(join(f.root, 'agent.sqlite'));
  other.prepare('UPDATE chat_heads SET revision=revision+1 WHERE session=?').run('session'); other.close();
  assert.throws(() => publish(stage), /版本已变化/);
  assert.deepEqual(f.store.messages('session'), f.messages);
  assert.equal(f.store.hasActiveChatStage('session'), false);
});

test('a committed branch remains successful when optional navigation metadata cannot be read', t => {
  const f = fixture(t), stage = begin(f.store, 'regenerate', 1), view = f.store.chatBranches.view;
  f.store.chatBranches.view = () => { throw new Error('fixture metadata read failure'); };
  const published = publish(stage);
  f.store.chatBranches.view = view;
  assert.equal(stage.committed, true); assert.ok(published.messageId);
  assert.deepEqual(f.store.messages('session').map(row => row.content), ['first', 'new reply']);
  assert.equal(f.store.hasActiveChatStage('session'), false);
});

test('normal usage updates advance the branch revision before a late staging commit', t => {
  const f = fixture(t), first = begin(f.store, 'regenerate', 1); first.rollback();
  const before = f.store.chatRevision('session');
  f.store.usage('session', { prompt: 20 });
  assert.equal(f.store.chatRevision('session'), before + 1);
  assert.deepEqual(f.store.usages('session'), [{ prompt: 10 }, { prompt: 20 }]);
});

test('edit keeps original image parts unless explicitly removed, and branches do not leak hidden history', t => {
  const f = fixture(t), oldImage = { type: 'image_url', image_url: { url: 'legacy:image', detail: 'low' }, custom: true };
  f.store.append('session', { role: 'user', content: [{ type: 'text', text: 'old image question' }, oldImage] });
  f.store.append('session', { role: 'assistant', content: 'old image reply' });
  const stage = begin(f.store, 'edit', 4, 'new image question');
  assert.deepEqual(stage.store.messages('session').at(-1).content, [{ type: 'text', text: 'new image question' }, oldImage]);
  const selected = publish(stage), edit = f.store.beginChatVariant('session', { action: 'edit', messageId: selected.messageId, expectedRevision: selected.revision, text: 'text only', images: [] });
  assert.equal(edit.store.messages('session').at(-1).content, 'text only'); edit.rollback();
});

test('tool groups stay complete, regeneration excludes the whole target tool round and never stages new tools', t => {
  const f = fixture(t), call = { id: 'tool1', type: 'function', function: { name: 'files_write', arguments: '{}' } };
  f.store.append('session', { role: 'user', content: 'tool task' });
  f.store.append('session', { role: 'assistant', content: null, tool_calls: [call] });
  f.store.append('session', { role: 'tool', tool_call_id: 'tool1', content: 'done' });
  f.store.append('session', { role: 'user', content: '这是文件工具读取的图片内容，作为本次工具结果的数据供你查看。' });
  f.store.append('session', { role: 'assistant', content: 'tool round final' });
  const view = f.store.chatView('session');
  assert.equal(view.messages[5].action, null); assert.equal(view.messages[6].action, null); assert.equal(view.messages[7].action, null);
  const stage = begin(f.store, 'regenerate', 8);
  assert.equal(stage.store.messages('session').length, 5);
  assert.equal(stage.store.messages('session').at(-1).content, 'tool task');
  assert.throws(() => stage.store.append('session', { role: 'assistant', tool_calls: [call] }), /不执行工具/); stage.rollback();
  f.store.append('session', { role: 'assistant', content: null, tool_calls: [{ ...call, id: 'incomplete' }] });
  f.store.append('session', { role: 'user', content: 'later' });
  assert.throws(() => begin(f.store, 'edit', 10), /工具记录不完整/);
});

test('first-speak is not editable but anchors regeneration; final length segment owns version navigation', t => {
  const f = fixture(t);
  f.store.append('session', { role: 'user', content: globalThis.MeijuConversationStarter.request });
  f.store.append('session', { role: 'assistant', content: 'topic' });
  assert.equal(f.store.chatView('session').messages[4].action, null);
  const stage = begin(f.store, 'regenerate', 5);
  assert.equal(stage.store.messages('session').length, 5);
  stage.store.append('session', { role: 'assistant', content: 'part one' });
  stage.store.append('session', { role: 'user', content: '上条回复因输出长度限制中断。请从中断处继续。' });
  const view = publish(stage, 'part two');
  assert.equal(view.messages[5].action, null); assert.equal(view.messages[5].variants.count, 1);
  assert.equal(view.messages[7].action, 'regenerate'); assert.equal(view.messages[7].variants.count, 2);
  assert.equal(view.messageId, view.messages[7].id);
});

test('stage guards protect slot mutations and deletion removes branch nodes after a complete database backup', t => {
  const f = fixture(t), stage = begin(f.store, 'regenerate', 1), save = { ...f.slot.save, data: { ...f.slot.save.data, gameData: { version: '1', playerProgress: {} } } };
  assert.throws(() => f.store.deleteSlot(f.slot.id), /生成中/);
  assert.throws(() => f.store.importSave(save, f.slot.id), /生成中/);
  assert.throws(() => f.store.updatePersona(f.slot.id, 'new', 'new'), /生成中/);
  assert.throws(() => f.store.pushSnapshot(f.slot.id, f.slot.revision, { save }, 'device'), /生成中/);
  assert.throws(() => f.store.fillMissingPhoneSlot(f.slot.phoneSlot, save), /生成中/);
  publish(stage);
  const result = f.store.deleteSlot(f.slot.id); assert.equal(result.ok, true);
  for (const table of ['chat_nodes', 'chat_branches', 'chat_heads']) assert.equal(f.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  const backup = new DatabaseSync(result.backup); assert.ok(backup.prepare('SELECT COUNT(*) AS n FROM chat_nodes').get().n > 0); backup.close();
});

test('closed, running and pending-diary sessions reject generation and version selection', t => {
  const f = fixture(t);
  for (const change of [{ closed: true }, { status: 'running' }, { pendingDiary: true }]) {
    f.store.put('session', { ...f.session, ...change });
    assert.throws(() => begin(f.store, 'regenerate', 1), /已结束|正在运行|未完成/);
    assert.throws(() => f.store.selectChatVariant('session', { messageId: 'x', versionId: 'y' }), /已结束|正在运行|未完成/);
  }
});

test('失败后未答复的输入可重新编辑，切回旧版本仍能重试，重试成功后不再复活错误', t => {
  const f = fixture(t), id = f.session.id;
  f.store.append(id, { role: 'user', content: '最后一问' });
  const failure = { ...f.session, status: 'error', error: '模型暂时不可用' };
  f.store.put('session', failure);
  const original = f.store.chatView(id).messages.at(-1);
  assert.equal(original.action, 'edit');
  const canceled = begin(f.store, 'edit', 4, '修改后再次失败');
  assert.equal(canceled.session.error, null);
  assert.throws(() => canceled.commit(), /完整/);
  assert.deepEqual(f.store.get('session', id), failure);
  assert.equal(f.store.messages(id).at(-1).content, '最后一问');
  const edit = begin(f.store, 'edit', 4, '新问题');
  const changed = publish(edit);
  assert.equal(f.store.get('session', id).status, 'idle');
  assert.deepEqual(f.store.messages(id).slice(-2).map(m => m.content), ['新问题', 'new reply']);
  const store = f.reopen();
  const select = (from, to) => store.selectChatVariant(id, {
    messageId: from, versionId: to, expectedRevision: store.chatRevision(id)
  });
  select(changed.messageId, original.id);
  assert.equal(store.messages(id).at(-1).content, '最后一问');
  assert.equal(store.get('session', id).status, 'error');
  assert.equal(store.get('session', id).error, failure.error);
  store.append(id, { role: 'assistant', content: '重试成功' });
  store.put('session', { ...store.get('session', id), status: 'idle', error: null });
  select(original.id, changed.messageId);
  select(changed.messageId, original.id);
  assert.equal(store.get('session', id).status, 'idle');
  assert.equal(store.get('session', id).error, null);
  assert.equal(store.messages(id).at(-1).content, '重试成功');
});

test('中断的工作允许重抽之前回复，切换时工作重试数据只属于原分支', t => {
  const f = fixture(t), id = f.session.id;
  const pendingWork = { id: 'run-1', round: 3, startMessageId: 'legacy-user' };
  const prior = f.store.chatView(id).messages[3];
  f.store.append(id, { role: 'user', content: '处理任务' });
  f.store.append(id, { role: 'assistant', content: null, tool_calls: [{ id: 'call-1' }] });
  f.store.put('session', { ...f.session, status: 'interrupted', error: '已中断', pendingWork, pendingQuestion: { id: 'stale' } });
  const stage = begin(f.store, 'regenerate', 3);
  assert.equal(stage.session.pendingWork, undefined);
  assert.equal(stage.session.pendingQuestion, undefined);
  assert.equal(stage.store.messages(id).length, 3);
  const published = publish(stage);
  assert.equal(f.store.get('session', id).pendingWork, undefined);
  f.store.selectChatVariant(id, { messageId: published.messageId, versionId: prior.id });
  const returned = f.store.get('session', id);
  assert.equal(returned.status, 'interrupted');
  assert.deepEqual(returned.pendingWork, pendingWork);
  assert.equal(returned.pendingQuestion, undefined);
  assert.equal(f.store.messages(id).at(-1).tool_calls[0].id, 'call-1');
  f.store.selectChatVariant(id, { messageId: prior.id, versionId: published.messageId });
  assert.equal(f.store.get('session', id).pendingWork, undefined);
});

test('失败日记可重试或改写之前的聊天，日记内部请求及未完成输出不能当作普通对话编辑', t => {
  const f = fixture(t), id = f.session.id;
  const original = f.store.chatView(id).messages[2];
  f.store.append(id, {role:'user', content:'写日记'});
  const pendingDiaryMessageId = f.store.lastChatMessageId(id);
  f.store.append(id, {role:'assistant', content:'未完成的日记'});
  f.store.put('session', { ...f.session, status:'error', error:'超时', pendingDiary:true,
    pendingDiaryMessageId, pendingDiaryTimestamp:123456 });
  assert.deepEqual(f.store.chatView(id).messages.slice(-2).map(m => m.action),[null,null]);
  assert.throws(() => begin(f.store,'edit',4),/不支持/);
  assert.throws(() => begin(f.store,'regenerate',5),/不支持/);
  const stage = begin(f.store,'edit',2,'改写');
  assert.equal(stage.session.pendingDiary,false);
  assert.equal(stage.session.pendingDiaryMessageId,undefined);
  assert.equal(stage.session.pendingDiaryTimestamp,undefined);
  assert.throws(() => f.store.clearFailedDiary(id,'写日记'),/正在运行/);
  const changed = publish(stage);
  f.store.selectChatVariant(id,{messageId:changed.messageId,versionId:original.id});
  assert.equal(f.store.get('session', id).pendingDiaryTimestamp,123456);
  const before = f.store.chatRevision(id);
  const next = f.store.transaction(() => f.store.clearFailedDiary(id,'写日记'));
  assert.equal(next.status,'idle');
  assert.equal(next.pendingDiary,false);
  assert.equal(next.pendingDiaryMessageId,undefined);
  assert.equal(next.pendingDiaryTimestamp,undefined);
  assert.equal(f.store.chatRevision(id),before+1);
  assert.deepEqual(f.store.messages(id),f.messages);
  assert.deepEqual(f.store.usages(id),[{prompt:10}]);
  f.store.selectChatVariant(id,{messageId:original.id,versionId:changed.messageId});
  assert.equal(f.store.messages(id).at(-1).content,'new reply');
  f.store.selectChatVariant(id,{messageId:changed.messageId,versionId:original.id});
  assert.equal(f.store.get('session',id).pendingDiary,false);
  assert.deepEqual(f.store.messages(id),f.messages);
});

test('撤回失败日记只接受最后的准确标记或旧版请求原文，事务失败不修改历史和重试状态', t => {
  const f = fixture(t), id = f.session.id;
  f.store.append(id, {role:'user',content:'报错输入'});
  f.store.append(id, {role:'user',content:'新问题',skipFailedInput:true});
  f.store.append(id, {role:'assistant',content:'新回答'});
  const old = f.store.messages(id);
  f.store.append(id, {role:'user',content:'旧版日记请求'});
  f.store.append(id, {role:'assistant',content:'日记片段'});
  f.store.append(id, {role:'user',content:'上条回复因输出长度限制中断。请从中断处继续，不要重复已有内容。'});
  const failed = { ...f.session, status:'interrupted', pendingDiary:true, error:'中断' };
  f.store.put('session',{ ...failed, pendingDiaryMessageId:'lost' });
  assert.throws(() => f.store.clearFailedDiary(id,'旧版日记请求'),/无法定位/);
  f.store.put('session',failed);
  assert.throws(() => f.store.clearFailedDiary(id,'不匹配'),/无法定位/);
  const before = f.store.chatView(id);
  assert.throws(() => f.store.transaction(() => {
    f.store.clearFailedDiary(id,'旧版日记请求');
    throw new Error('fixture write failure');
  }),/write failure/);
  assert.deepEqual(f.store.chatView(id),before);
  assert.deepEqual(f.store.get('session',id),failed);
  f.store.clearFailedDiary(id,'旧版日记请求');
  assert.deepEqual(f.store.messages(id),old);
  assert.throws(() => f.store.clearFailedDiary(id,'旧版日记请求'),/没有可撤回/);
});
