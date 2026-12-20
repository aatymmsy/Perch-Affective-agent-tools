import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { startApp } from '../src/server.mjs';

test('global lorebooks update existing sessions, stay out of work, and survive restart', async t => {
  const prefix = 'meiju-world-info-http-';
  const root = mkdtempSync(join(tmpdir(), prefix));
  const calls = [];
  let app;
  t.after(async () => {
    await app?.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith(prefix));
    rmSync(root, { recursive: true, force: true });
  });

  async function start() {
    app = await startApp({
      root, port: 0, syncPort: 0,
      callModel: async (_profile, _key, messages) => {
        calls.push(structuredClone(messages));
        return { message: { content: '收到。' }, finish: 'stop', usage: {} };
      }
    });
    const page = await (await fetch(app.url)).text();
    const token = page.match(/name="agent-token" content="([^"]+)"/)[1];
    return (path, payload) => fetch(app.url + '/api' + path, {
      headers: { 'X-Agent-Token': token },
      ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) })
    });
  }

  let api = await start();
  const data = async (path, body) => {
    const response = await api(path, body);
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const { slots } = await data('/state');
  await data('/slots/' + slots[0].id + '/persona', { persona: '# 测试角色\n在盐港管理灯塔。' });
  const session = await data('/sessions', { slotId: slots[0].id });
  const format = entries => JSON.stringify({ entries });
  const before = { name: '灯塔.json', content: format({ 0: { uid: 0, constant: true, position: 0, content: '灯塔底座使用青石。' } }) };
  const after = { name: '港口.json', content: format({ 0: { uid: 0, key: ['铜铃'], position: 1, content: '铜铃挂在出港栈桥的右侧。' } }) };
  const { book: tower } = await data('/world-info/import', before);
  const { book: port } = await data('/world-info/import', after);
  assert.equal(tower.enabled, true);
  assert.equal(port.enabled, true);
  assert.equal((await data('/world-info/import', before)).duplicate, true);
  assert.notEqual(tower.id, port.id);

  const run = async (text, extra) => {
    const response = await api('/sessions/' + session.id + '/run', { text, ...extra });
    assert.equal(response.status, 200);
    const events = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).type, 'done');
    return events.find(event => event.type === 'usage')?.usage.context.worldInfo;
  };
  assert.equal((await run('铜铃响了吗？')).count, 2);
  const locations = calls.at(-1).map(row => row.content);
  const persona = locations.findIndex(item => typeof item === 'string' && item.startsWith('本会话人设（固定快照）'));
  const towerAt = locations.findIndex(item => typeof item === 'string' && item.includes('灯塔底座使用青石。'));
  const portAt = locations.findIndex(item => typeof item === 'string' && item.includes('铜铃挂在出港栈桥的右侧。'));
  assert.ok(towerAt >= 0 && towerAt < persona && portAt > persona);
  const saved = await data('/sessions/' + session.id);
  assert.deepEqual(saved.system, session.system);
  assert.equal(JSON.stringify(saved.messages).includes('青石'), false);
  assert.equal(await run('读取文件里的铜铃一节。', { work: true }), undefined);

  await data('/world-info/' + tower.id, { enabled: false });
  assert.equal((await run('我又听见了铜铃。')).count, 1);
  assert.equal((await api('/world-info/' + port.id + '/delete', {})).status, 400);
  await app.close();
  app = null;
  api = await start();
  const { books } = await data('/world-info');
  assert.deepEqual(books.map(book => [book.name, book.enabled]), [['灯塔', false], ['港口', true]]);
  assert.ok(books.every(book => !Object.hasOwn(book, 'entries')));
  await data('/world-info/' + port.id + '/delete', { confirmed: true });
  assert.equal((await data('/world-info')).books.length, 1);
});
