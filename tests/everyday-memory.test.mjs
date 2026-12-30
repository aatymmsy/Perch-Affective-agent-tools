import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../src/agent.mjs';
import { Store } from '../src/store.mjs';
import { createSession } from '../src/prompts.mjs';
import { TOOLS } from '../src/tools.mjs';
import { activeMemories, forgetMemory, migrateMemories } from '../src/memory.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-everyday-'));
  let store = new Store(root);
  const slot = store.createSlot(), requests = [], replies = [];
  const { id } = createSession(store, slot.id, {
    model: 'fixture', workspace: join(root, 'files'), permissions: 'workspace',
    maxContextChars: 400000, historyChars: 12000, maxTokens: 8192
  }, TOOLS);
  const agent = new Agent(store, () => '', async (_profile, _key, messages) => {
    requests.push(structuredClone(messages));
    return { message: { content: replies.shift() ?? '嗯，听到了。' }, finish: 'stop', usage: {} };
  });
  async function close() { if (store === agent.store) await agent.close(); store.close(); }
  t.after(async () => { await close(); rmSync(root, { recursive: true, force: true }); });
  return {
    id, requests, replies, get store() { return store; },
    run: (text, options) => agent.run(id, text, undefined, options),
    notes: () => activeMemories(store, slot.id),
    async restart() { await close(); store = new Store(root); migrateMemories(store); }
  };
}

test('用户主动开场和普通聊天无需角色标签即可留下日常事实，重启不重复写入', async t => {
  const f = fixture(t);
  await f.run('记住，我喝咖啡不加糖。', { manualOpening: 'light' });
  assert.match(f.notes()[0].content, /咖啡不加糖/);
  await f.run('我最近在学 Java。');
  await f.run('周日我们约好一起去书店。');
  const notes = f.notes();
  assert.equal(notes.length, 3);
  assert.ok(notes.some(m => m.content.includes('Java')));
  assert.ok(notes.some(m => m.content.includes('书店') && m.kind === 'event'));
  assert.equal(f.requests.length, 3);
  assert.doesNotMatch(JSON.stringify(f.requests), /memoryPolicy/);
  await f.restart();
  assert.deepEqual(f.notes(), notes);
});

test('反问、随口示爱、工作和拒答在当轮与重启回填时都跳过', async t => {
  const f = fixture(t);
  await f.run('喜不喜欢我呀');
  await f.run('我爱你');
  await f.run('我爱你呀');
  await f.run('我喜欢花茶。', { work: true });
  f.replies.push('抱歉，我无法满足这个请求。');
  await f.run('我喜欢打网球。');
  assert.equal(f.store.usages(f.id).at(-1).outcome, 'refusal');
  assert.deepEqual(f.store.list('memory'), []);
  await f.restart();
  assert.deepEqual(f.store.list('memory'), []);
});

test('旧版未标记的聊天仍按当时的规则回填，不批量添加新的推断', async t => {
  const f = fixture(t);
  for (const content of ['我爱你呀', '我最近在学 Java。']) {
    f.store.append(f.id, { role: 'user', content });
    f.store.append(f.id, { role: 'assistant', content: '嗯。' });
  }
  await f.restart();
  assert.equal(f.notes().length, 1);
  assert.match(f.notes()[0].content, /我爱你呀/);
});

test('编辑始终只展示当前分支的日常记忆，旧分支主动遗忘的内容重启后不复活', async t => {
  const f = fixture(t);
  await f.run('我最近在学 Java。');
  const original = f.store.chatView(f.id);
  await f.run('周日我们约好一起去书店。', { variant: {
    action: 'edit', messageId: original.messages[0].id, expectedRevision: original.revision
  } });
  const edited = f.store.chatView(f.id);
  assert.equal(f.notes().length, 1);
  assert.match(f.notes()[0].content, /书店/);
  f.store.selectChatVariant(f.id, { messageId: edited.messages[0].id,
    versionId: original.messages[0].id, expectedRevision: edited.revision });
  assert.equal(f.notes().length, 1);
  assert.match(f.notes()[0].content, /Java/);
  forgetMemory(f.store, f.notes()[0].id);
  await f.restart();
  assert.deepEqual(f.notes(), []);
  assert.equal(f.store.list('memory').length, 1);
  assert.match(f.store.list('memory')[0].content, /书店/);
});
