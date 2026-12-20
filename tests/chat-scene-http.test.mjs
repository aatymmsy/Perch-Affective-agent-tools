import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/server.mjs';

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'perch-home-scene-')), requests = [];
  const app = await startApp({ root, port: 0, callModel: async (profile, key, messages) => {
    requests.push(structuredClone(messages));
    return { message: { content: '这是一条隔离测试回复。' }, finish: 'stop', usage: {} };
  } });
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const html = await (await fetch(app.url)).text();
  const headers = { 'X-Agent-Token': html.match(/name="agent-token" content="([^"]+)"/)?.[1] };
  const api = (path, body) => fetch(app.url + '/api' + path, { headers, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
  const state = async () => (await api('/state')).json();
  const create = async slotId => (await api('/sessions', { slotId })).json();
  const run = (session, body) => api('/sessions/' + session.id + '/run', body);
  const read = async session => (await api('/sessions/' + session.id)).json();
  const done = async (session, body) => {
    const result = await run(session, body);
    assert.equal(result.status, 200);
    const events = (await result.text()).trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).type, 'done');
  };
  return { app, requests, api, state, create, run, read, done };
}
const systems = request => request.filter(message => message.role === 'system').map(message => message.content).join('\n');
const pond = { place: 'pond', period: 'night' };

test('手机绑定编号 1 才能使用家园场景，模式变更沿用同一会话且不写入历史', async t => {
  const f = await setup(t);
  const initial = await f.state();
  assert.equal(initial.scene.available, true);
  const slotOne = initial.slots.find(slot => slot.phoneSlot === 1);
  const oldSlot = await f.create(slotOne.id);
  const before = oldSlot.system;
  const slotTwo = await (await f.api('/slots', { name: '手机槽位 1' })).json();
  assert.equal(slotTwo.phoneSlot, 2);
  const unrelated = await f.create(slotTwo.id);
  assert.equal((await f.run(unrelated, { text: '测试隔离', scene: pond })).status, 400);
  assert.equal((await f.run(oldSlot, { text: '无效地点', scene: { place: 'invalid', period: 'night' } })).status, 400);
  assert.equal(f.requests.length, 0);
  await f.done(oldSlot, { text: '普通聊天的一句' });
  await f.done(oldSlot, { text: '到池边聊', scene: pond });
  const scenePrompt = systems(f.requests.at(-1));
  assert.match(scenePrompt, /锦鲤池塘/);
  assert.match(scenePrompt, /夜景/);
  assert.ok(f.requests.at(-1).some(message => message.content === '普通聊天的一句'));
  await f.done(oldSlot, { text: '回到普通模式' });
  assert.notEqual(systems(f.requests.at(-1)), scenePrompt);
  assert.doesNotMatch(systems(f.requests.at(-1)), /锦鲤池塘/);
  const history = await f.read(oldSlot);
  assert.equal(history.id, oldSlot.id);
  assert.deepEqual(history.system, before);
  assert.doesNotMatch(JSON.stringify(history.messages), /锦鲤池塘/);
});

test('旧回复的版本生成沿用当前场景，结束并写日记使用原有上下文', async t => {
  const f = await setup(t);
  const session = await f.create((await f.state()).slots[0].id);
  await f.done(session, { firstSpeak: true, scene: { place: 'garden', period: 'day' } });
  assert.match(systems(f.requests.at(-1)), /庭院/);
  let view = await f.read(session);
  await f.done(session, { scene: pond, variant: {
    action: 'regenerate', messageId: view.messages.find(row => row.regeneratable).messageId, expectedRevision: view.chatRevision,
  } });
  assert.match(systems(f.requests.at(-1)), /锦鲤池塘/);
  view = await f.read(session);
  assert.equal(view.messages.find(row => row.regeneratable).versions.total, 2);
  await f.done(session, { diary: true, scene: pond });
  assert.doesNotMatch(systems(f.requests.at(-1)), /锦鲤池塘/);
  assert.equal((await f.read(session)).closed, true);
});

test('家园资源从本机白名单提供，允许本机沙盒嵌入', async t => {
  const { app } = await setup(t);
  const base = app.url + '/scenes/qiju/';
  const resources = [
    ['index.html', /text\/html/], ['embed.css', /text\/css/], ['embed.js', /javascript/],
    ['fallback.png', /image\/png/], ['preview-pond-night.webp', /image\/webp/],
  ];
  for (const [file, type] of resources) {
    const result = await fetch(base + file);
    assert.equal(result.status, 200, file);
    assert.match(result.headers.get('content-type'), type);
    assert.match(result.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.ok((await result.arrayBuffer()).byteLength > 0);
  }
  assert.equal((await fetch(base + 'provenance.md')).status, 404);
  assert.equal((await fetch(base + '%2E%2E%2F%2E%2E%2Fdata%2Fconfig.json')).status, 404);
  assert.equal((await fetch(base + 'index.html', { headers: { Origin: 'http://another.test' } })).status, 403);
});
