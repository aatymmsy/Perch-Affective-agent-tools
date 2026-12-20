import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'perch-slot-delete-')), store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store };
}
function snapshot(db) {
  return {
    docs: db.prepare('SELECT kind,id,json FROM docs ORDER BY kind,id').all(),
    messages: db.prepare('SELECT seq,session,json FROM messages ORDER BY seq').all(),
    usages: db.prepare('SELECT seq,session,json FROM usages ORDER BY seq').all(),
  };
}

test('删除空间完整清理关联记录和旧别名，保留其他空间、配对、历史归档与产出文件；备份可恢复原库', t => {
  const { root, store } = setup(t), slot = store.createSlot('准备删除的人设'), other = store.createSlot('保留的人设');
  store.put('slot_alias', { id: 'legacy-one', targetId: slot.id });
  store.put('slot_alias', { id: 'legacy-two', targetId: 'legacy-one' });
  store.put('slot_alias', { id: 'keep-alias', targetId: other.id });
  const archive = store.put('slot_archive', { id: 'old-archive', canonicalId: slot.id, slot: { ...slot, id: 'old-archive' } });
  store.put('session', { id: 'remove-one', slotId: slot.id, status: 'idle' });
  store.put('session', { id: 'remove-two', slotId: 'legacy-two', status: 'idle', closed: true });
  const keepSession = store.put('session', { id: 'keep-session', slotId: other.id, status: 'running' });
  for (const session of ['remove-one', 'remove-two', 'keep-session']) {
    store.append(session, { role: 'user', content: `消息 ${session}` });
    store.usage(session, { input: 12 });
  }
  store.put('memory', { id: 'remove-memory', slotId: 'legacy-one', content: '待删除记忆' });
  store.put('diary', { id: 'remove-diary', slotId: slot.id, content: '待删除日记' });
  store.put('conflict', { id: 'remove-conflict', slotId: 'legacy-two', payload: {} });
  const file = join(root, 'files', 'keep.txt'); writeFileSync(file, '生成文件原样保留');
  store.put('artifact', { id: 'remove-artifact', sessionId: 'remove-one', path: file });
  store.put('approval', { id: 'remove-approval', sessionId: 'remove-one', status: 'cancelled' });
  store.put('memory_tombstone', { id: `${slot.id}:forgotten`, timestamp: 1 });
  store.put('memory_tombstone', { id: 'legacy-two:forgotten', timestamp: 2 });
  const keep = [
    ['memory', { id: 'keep-memory', slotId: other.id, content: '保留记忆' }],
    ['diary', { id: 'keep-diary', slotId: other.id, content: '保留日记' }],
    ['artifact', { id: 'keep-artifact', sessionId: 'keep-session', path: file }],
    ['approval', { id: 'keep-approval', sessionId: 'keep-session', status: 'pending' }],
    ['conflict', { id: 'keep-conflict', slotId: other.id }],
    ['memory_tombstone', { id: `${other.id}:forgotten`, timestamp: 3 }],
    ['device', { id: 'paired-phone', tokenHash: 'original-token' }],
    ['sync_receipt', { id: 'paired-phone:1', number: 1 }],
  ];
  for (const [kind, value] of keep) store.put(kind, value);
  const before = snapshot(store.db), otherMessages = store.messages('keep-session'), otherUsages = store.usages('keep-session');
  const result = store.deleteSlot(slot.id);
  assert.equal(result.ok, true); assert.equal(result.id, slot.id); assert.equal(result.name, slot.name);
  assert.match(result.backup, /before-slot-delete-.*\.sqlite$/);
  assert.equal(store.get('slot', slot.id), null); assert.equal(store.get('slot', 'legacy-one'), null); assert.equal(store.get('slot', 'legacy-two'), null);
  assert.deepEqual(store.list('slot'), [other]); assert.deepEqual(store.list('slot_alias'), [{ id: 'keep-alias', targetId: other.id }]);
  assert.deepEqual(store.get('slot_archive', archive.id), archive);
  for (const key of ['remove-one', 'remove-two']) {
    assert.equal(store.get('session', key), null); assert.deepEqual(store.messages(key), []); assert.deepEqual(store.usages(key), []);
  }
  for (const kind of ['memory', 'diary', 'conflict', 'artifact', 'approval']) assert.equal(store.list(kind).length, 1);
  assert.deepEqual(store.list('memory_tombstone'), [keep.find(([kind]) => kind === 'memory_tombstone')[1]]);
  for (const [kind, value] of keep) assert.deepEqual(store.get(kind, value.id), value);
  assert.deepEqual(store.get('session', keepSession.id), keepSession);
  assert.deepEqual(store.messages(keepSession.id), otherMessages); assert.deepEqual(store.usages(keepSession.id), otherUsages);
  assert.equal(readFileSync(file, 'utf8'), '生成文件原样保留');
  const backup = new DatabaseSync(result.backup, { readOnly: true });
  try { assert.deepEqual(snapshot(backup), before); } finally { backup.close(); }
});

test('允许通过旧别名删除最后一个空间，不自动创建占位；重复或无效删除无任何写入', t => {
  const { root, store } = setup(t), slot = store.createSlot('最后的人设');
  store.put('slot_alias', { id: 'previous', targetId: slot.id });
  const result = store.deleteSlot('previous');
  assert.equal(result.id, slot.id); assert.deepEqual(store.list('slot'), []); assert.equal(store.get('slot', 'previous'), null);
  const before = snapshot(store.db), backups = readdirSync(join(root, 'backups'));
  assert.throws(() => store.deleteSlot(slot.id), /槽位不存在/);
  assert.throws(() => store.deleteSlot('previous'), /槽位不存在/);
  assert.deepEqual(snapshot(store.db), before); assert.deepEqual(readdirSync(join(root, 'backups')), backups);
  assert.ok(store.createSlot('重新新建').id);
});

test('任一相关会话运行中就拒绝删除，包括遗留别名的会话；拒绝时不创建备份', t => {
  const { root, store } = setup(t), slot = store.createSlot('运行中的人设');
  store.put('slot_alias', { id: 'old-slot', targetId: slot.id });
  store.put('session', { id: 'not-selected', slotId: 'old-slot', status: 'running' });
  store.append('not-selected', { role: 'user', content: '正在生成' });
  const before = snapshot(store.db);
  assert.throws(() => store.deleteSlot(slot.id), /生成中的会话/);
  assert.deepEqual(snapshot(store.db), before); assert.deepEqual(readdirSync(join(root, 'backups')), []);
});

test('关联清理任一步失败时回滚整个删除，完整备份仍可用', t => {
  const { root, store } = setup(t), slot = store.createSlot('原子删除');
  store.put('session', { id: 'session', slotId: slot.id, status: 'idle' });
  store.append('session', { role: 'user', content: '事务应恢复这条消息' });
  store.usage('session', { input: 9 });
  store.put('memory', { id: 'blocked', slotId: slot.id, content: '触发失败' });
  store.db.exec("CREATE TRIGGER prevent_test_memory_delete BEFORE DELETE ON docs WHEN OLD.kind='memory' BEGIN SELECT RAISE(ABORT,'simulated delete failure'); END;");
  const before = snapshot(store.db);
  assert.throws(() => store.deleteSlot(slot.id), /simulated delete failure/);
  assert.deepEqual(snapshot(store.db), before);
  const backups = readdirSync(join(root, 'backups')).filter(name => name.endsWith('.sqlite'));
  assert.equal(backups.length, 1);
  const backup = new DatabaseSync(join(root, 'backups', backups[0]), { readOnly: true });
  try { assert.deepEqual(snapshot(backup), before); } finally { backup.close(); }
});
