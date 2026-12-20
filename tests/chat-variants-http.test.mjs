import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/server.mjs';
import { contentText } from '../src/images.mjs';

const reply = content => ({ message: { content }, finish: 'stop', usage: {} });
const visibleText = row => row.messages.map(message => contentText(message.content));
const lastText = messages => contentText(messages.findLast(message => message.role === 'user')?.content);

async function setup(t, callModel) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-variants-http-'));
  const app = await startApp({ root, port: 0, callModel });
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const page = await (await fetch(app.url)).text();
  const headers = { 'X-Agent-Token': page.match(/name="agent-token" content="([^"]+)"/)[1] };
  const api = (path, body) => fetch(app.url + '/api' + path, {
    headers,
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  const { slots } = await (await api('/state')).json();
  const slotId = slots[0].id;
  const { id } = await (await api('/sessions', { slotId })).json();
  const path = '/sessions/' + id;
  const read = async () => (await api(path)).json();
  const run = body => api(path + '/run', body);
  const stream = async body => (await (await run(body)).text()).trim().split('\n').map(JSON.parse);
  const variant = (row, message, action, text) => ({ text, variant: { messageId: message.messageId, action, expectedRevision: row.chatRevision } });
  const select = (row, message, targetId) => api(path + '/variants', { messageId: message.messageId, targetId, expectedRevision: row.chatRevision });
  return { app, api, read, run, stream, variant, select, slotId, path };
}

test('旧聊天可编辑较早输入，通过左右切换保留两边的后续聊天', async t => {
  const f = await setup(t, async (profile, key, messages) => reply('回应：' + lastText(messages)));
  assert.equal((await f.stream({ text: '旧计划' })).at(-1).type, 'done');
  assert.equal((await f.stream({ text: '旧计划的后续' })).at(-1).type, 'done');
  const original = await f.read();
  assert.ok(original.messages[0].messageId && original.messages[1].messageId);
  assert.equal(original.messages[0].editable, true);
  assert.equal(original.messages[1].regeneratable, true);
  assert.deepEqual(original.messages[0].versions, { index: 1, total: 1, previous: null, next: null });
  assert.equal((await f.stream(f.variant(original, original.messages[0], 'edit', '新计划'))).at(-1).type, 'done');
  let fork = await f.read();
  assert.deepEqual(visibleText(fork), ['新计划', '回应：新计划']);
  assert.equal(fork.messages[0].versions.index, 2);
  assert.equal((await f.stream({ text: '新计划的后续' })).at(-1).type, 'done');
  fork = await f.read();
  assert.equal((await f.select(fork, fork.messages[0], fork.messages[0].versions.previous)).status, 200);
  const restored = await f.read();
  assert.deepEqual(visibleText(restored), visibleText(original));
  assert.equal(restored.messages[0].messageId, original.messages[0].messageId);
  assert.equal(restored.messages[0].versions.index, 1);
  assert.equal((await f.select(restored, restored.messages[0], restored.messages[0].versions.next)).status, 200);
  assert.deepEqual(visibleText(await f.read()), visibleText(fork));
  assert.equal((await f.run(f.variant(original, original.messages[0], 'edit', '过期窗口'))).status, 409);
  assert.equal((await f.run({ text: '过期窗口继续聊天', expectedRevision: original.chatRevision })).status, 409);
  assert.deepEqual(visibleText(await f.read()), visibleText(fork));
});

test('重新输出复用原输入和图片，模型只收到选中分支，旧版本可回看', async t => {
  const prompts = [];
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const f = await setup(t, async (profile, key, messages, tools) => {
    prompts.push({ messages, tools });
    return reply('输出 ' + prompts.length);
  });
  await f.stream({ text: '看图', images: [image] });
  const original = await f.read();
  assert.equal((await f.stream(f.variant(original, original.messages[1], 'regenerate'))).at(-1).type, 'done');
  const alternate = await f.read();
  assert.deepEqual(visibleText(alternate), ['看图', '输出 2']);
  assert.deepEqual(alternate.messages[0].content, original.messages[0].content);
  assert.equal(alternate.messages[1].versions.total, 2);
  assert.deepEqual(prompts[1].messages.at(-1).content, original.messages[0].content);
  assert.ok(!prompts[1].messages.some(message => message.content === '输出 1'));
  assert.ok(!prompts[1].tools?.length);
  assert.equal((await f.select(alternate, alternate.messages[1], alternate.messages[1].versions.previous)).status, 200);
  const selected = await f.read();
  assert.deepEqual(visibleText(selected), ['看图', '输出 1']);
  assert.equal((await f.stream(f.variant(selected, selected.messages[0], 'edit', '重写图注'))).at(-1).type, 'done');
  const edited = await f.read();
  assert.equal(contentText(edited.messages[0].content), '重写图注');
  assert.deepEqual(edited.messages[0].content.at(-1), original.messages[0].content.at(-1));
});

test('生成时仍可读取原分支，并发写入被拒绝，停止后保留原版本', async t => {
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const f = await setup(t, async (profile, key, messages, tools, signal) => {
    if (lastText(messages) !== '较慢的编辑') return reply('原始回复');
    started();
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('任务已停止')), { once: true });
    });
  });
  await f.stream({ text: '原始输入' });
  const original = await f.read();
  const pending = f.stream(f.variant(original, original.messages[0], 'edit', '较慢的编辑'));
  await entered;
  try {
    const working = await f.read();
    assert.equal(working.status, 'running');
    assert.deepEqual(working.messages, original.messages);
    assert.equal((await f.run({ text: '同时发送' })).status, 409);
    assert.equal((await f.select(original, original.messages[0], 'irrelevant')).status, 409);
  } finally {
    await f.api(f.path + '/stop', {});
  }
  assert.equal((await pending).at(-1).type, 'error');
  const restored = await f.read();
  assert.equal(restored.status, 'idle');
  assert.deepEqual(restored.messages, original.messages);
  assert.equal(restored.chatRevision, original.chatRevision);
});

test('聊天短记忆只向新会话和旧事检索提供当前分支支持的内容', async t => {
  const priorNote = '小雪：今天哥哥把旧玉章放进木盒。';
  const newNote = '小雪：今天哥哥把新瓷杯放进柜子。';
  const f = await setup(t, async (profile, key, messages) => {
    const note = lastText(messages).includes('瓷杯') ? newNote : priorNote;
    const [speaker, text] = note.split('：');
    return reply('我记住了。<记忆>' + JSON.stringify([{ speaker, text, kind: 'event' }]) + '</记忆>');
  });
  await f.stream({ text: '我把旧玉章放进木盒了。' });
  const original = await f.read();
  assert.equal((await f.stream(f.variant(original, original.messages[0], 'edit', '我把新瓷杯放进柜子了。'))).at(-1).type, 'done');
  const fork = await f.read();
  const memories = async () => {
    const rows = await (await f.api('/slots/' + f.slotId + '/memories')).json();
    return rows.map(row => row.content);
  };
  assert.deepEqual(await memories(), [newNote]);
  const next = await (await f.api('/sessions', { slotId: f.slotId })).json();
  assert.ok(next.system.some(message => message.content.includes(newNote)));
  assert.ok(!next.system.some(message => message.content.includes(priorNote)));
  assert.equal((await f.select(fork, fork.messages[0], fork.messages[0].versions.previous)).status, 200);
  assert.deepEqual(await memories(), [priorNote]);
});
