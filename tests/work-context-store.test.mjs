import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { createSession } from '../src/prompts.mjs';
import { prepareContext } from '../src/context.mjs';
import { STYLE, WORK_INSTRUCTION } from '../src/prompt-rules.mjs';
import { TOOLS, executeTool } from '../src/tools.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-work-context-'));
  let current = new Store(root);
  t.after(() => { current.close(); rmSync(root, { recursive: true, force: true }); });
  const slot = current.createSlot();
  const session = createSession(current, slot.id, { model: 'fixture', workspace: join(root, 'files'), permissions: 'workspace', historyChars: 4000, maxContextChars: 400000 }, TOOLS);
  return { root, store: current, slot, session, reopen() { current.close(); current = new Store(root); return current; } };
}

test('work replaces only outgoing chat style; ordinary snapshots, identity and permissions remain intact', t => {
  const { store, session } = fixture(t);
  store.append(session.id, { role: 'user', content: '整理本地测试报告' });
  const original = structuredClone(session), persisted = store.get('session', session.id), ordinary = prepareContext(store, session);
  const work = prepareContext(store, session, { work: true, permissions: 'ask' });
  assert.equal(work.messages.filter(m => m.content.startsWith(WORK_INSTRUCTION)).length, 1);
  assert.ok(!work.messages.some(m => m.content === STYLE));
  for (const message of original.system.filter(m => m.content !== STYLE && m.content !== globalThis.MeijuSyncEngine.MEMORY_INSTRUCTION)) assert.ok(work.messages.some(m => m.content === message.content));
  assert.ok(!work.messages.some(m => m.content === globalThis.MeijuSyncEngine.MEMORY_INSTRUCTION));
  assert.match(work.messages.find(m => m.content.startsWith(WORK_INSTRUCTION)).content, /使用 ask_user 工具/);
  assert.ok(work.messages.some(m => m.content.includes('当前工具权限已由用户切换为：操作前询问')));
  assert.deepEqual(session, original);
  assert.deepEqual(store.get('session', session.id), persisted);
  assert.deepEqual(prepareContext(store, session), ordinary);
  assert.deepEqual(prepareContext(store, session, { work: true, diary: true }), prepareContext(store, session, { diary: true }));
});

test('work handles old style snapshots once and readonly generations receive no tool invitation', t => {
  const { store, session } = fixture(t);
  delete session.promptVersion;
  session.system[1] = { role: 'system', content: '工具操作完成后，仍以当前人设原有的口吻与用户交谈。旧版文学风格。' };
  const before = structuredClone(session);
  const view = prepareContext(store, session, { work: true, workTools: false });
  assert.equal(view.messages.filter(m => m.content.startsWith(WORK_INSTRUCTION)).length, 1);
  assert.ok(!view.messages.some(m => m.content.startsWith('工具操作完成后，仍以当前人设')));
  assert.ok(!view.messages.some(m => m.content === globalThis.MeijuSyncEngine.MEMORY_INSTRUCTION));
  const instruction = view.messages.find(m => m.content.startsWith(WORK_INSTRUCTION)).content;
  assert.match(instruction, /不得调用工具或 ask_user/);
  assert.ok(!instruction.includes('使用 ask_user 工具'));
  assert.deepEqual(session, before);
});

test('independent public work/question docs never enter history, context budget or chat revision', async t => {
  const { store, session, slot } = fixture(t);
  store.append(session.id, { role: 'user', content: '读取测试结果' });
  store.append(session.id, { role: 'assistant', content: '已完成检查。' });
  const messages = store.messages(session.id), context = prepareContext(store, session), revision = store.chatRevision(session.id), anchor = store.lastChatMessageId(session.id);
  store.put('work_event', { id: 'event', slotId: slot.id, sessionId: session.id, workId: 'work', content: '仅供界面显示的公开进度'.repeat(20000), anchorMessageId: anchor });
  store.put('work_question', { id: 'question', slotId: slot.id, sessionId: session.id, workId: 'work', question: '请选择目录', answer: '夹具目录' });
  assert.deepEqual(store.messages(session.id), messages);
  assert.deepEqual(prepareContext(store, session), context);
  assert.equal(store.chatRevision(session.id), revision);
  assert.equal(store.lastChatMessageId(session.id), anchor);
  const history = await executeTool(store, session, { id: 'history', type: 'function', function: { name: 'history_read', arguments: '{"start":0,"count":8}' } });
  assert.equal(history.total, 2);
  assert.ok(!JSON.stringify(history).includes('仅供界面'));
  assert.ok(!JSON.stringify(history).includes('请选择目录'));
});

test('last message anchors follow active branch selection, survive restart and avoid reading message bodies', t => {
  const f = fixture(t), key = f.session.id;
  assert.equal(f.store.lastChatMessageId(key), null);
  for (const message of [{ role: 'user', content: '第一问' }, { role: 'assistant', content: '旧答复' }, { role: 'user', content: '旧后续' }, { role: 'assistant', content: '旧结尾' }]) f.store.append(key, message);
  const old = f.store.chatView(key), oldTail = old.messages.at(-1).id;
  assert.equal(f.store.lastChatMessageId(key), oldTail);
  const stage = f.store.beginChatVariant(key, { action: 'regenerate', messageId: old.messages[1].id, expectedRevision: old.revision });
  stage.store.append(key, { role: 'assistant', content: '新答复' });
  assert.equal(f.store.lastChatMessageId(key), oldTail);
  const published = stage.commit(), newTail = published.messages.at(-1).id;
  const records = f.store.chatBranches.records;
  f.store.chatBranches.records = () => { throw new Error('must not load chat payloads'); };
  assert.equal(f.store.lastChatMessageId(key), newTail);
  f.store.chatBranches.records = records;
  const restarted = f.reopen();
  assert.equal(restarted.lastChatMessageId(key), newTail);
  const view = restarted.chatView(key);
  restarted.selectChatVariant(key, { messageId: view.messages[1].id, versionId: old.messages[1].id, expectedRevision: view.revision });
  assert.equal(restarted.lastChatMessageId(key), oldTail);
});

test('slot deletion removes only associated work docs and keeps a complete rollback backup', t => {
  const { store, slot } = fixture(t), other = store.createSlot('保留');
  store.put('slot_alias', { id: 'old-slot', targetId: slot.id });
  store.put('session', { id: 'old-session', slotId: 'old-slot', status: 'idle' });
  for (const kind of ['work_event', 'work_question']) {
    store.put(kind, { id: `${kind}-slot`, slotId: 'old-slot' });
    store.put(kind, { id: `${kind}-session`, sessionId: 'old-session' });
    store.put(kind, { id: `${kind}-keep`, slotId: other.id });
  }
  const result = store.deleteSlot(slot.id);
  const backup = new DatabaseSync(result.backup, { readOnly: true });
  try {
    for (const kind of ['work_event', 'work_question']) {
      assert.equal(store.get(kind, `${kind}-slot`), null);
      assert.equal(store.get(kind, `${kind}-session`), null);
      assert.ok(store.get(kind, `${kind}-keep`));
      assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM docs WHERE kind=?').get(kind).n, 3);
    }
  } finally { backup.close(); }
});
