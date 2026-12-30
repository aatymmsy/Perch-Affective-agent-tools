import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Store } from '../src/store.mjs';
import { SyncService } from '../src/sync.mjs';
import { importWorldInfo, updateWorldInfo, deleteWorldInfo } from '../src/world-info-library.mjs';

test('paired LAN returns only the ordered world library, with change and deletion revisions', async t => {
  const prefix = 'meiju-world-info-lan-';
  const root = mkdtempSync(join(tmpdir(), prefix));
  const store = new Store(root);
  const service = new SyncService(store);
  t.after(async () => {
    await service.stop();
    store.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith(prefix));
    rmSync(root, { recursive: true, force: true });
  });
  store.createSlot('槽位不属于世界书同步');
  await service.start(0);
  const url = 'http://127.0.0.1:' + service.port;
  const probe = (path, token) => fetch(url + path, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  assert.equal((await probe('/v1/world-info')).status, 401);
  const pairResponse = await fetch(url + '/v1/pair', {
    method: 'POST', body: JSON.stringify({ code: service.info().pairingCode, name: '测试手机' })
  });
  assert.equal(pairResponse.status, 200);
  const { token, deviceId, serverId } = await pairResponse.json();

  const add = (name, content) => importWorldInfo(store, { name, content: JSON.stringify({
    entries: { 0: { constant: true, content, position: 1 } }
  }) }).book;
  const first = add('阅读', '博物馆星期一闭馆。');
  const second = add('限定', 'nsfw 作为旧版分类关键词，不应改变整本书的作用范围。');
  updateWorldInfo(store, second.id, { enabled: false });

  const pull = async query => {
    const response = await probe('/v1/world-info' + (query ? '?revision=' + query : ''), token);
    assert.equal(response.status, 200);
    return response.json();
  };
  const both = await pull();
  assert.deepEqual(Object.keys(both).sort(), ['books', 'revision', 'serverId', 'version']);
  assert.equal(both.version, 1);
  assert.equal(both.serverId, serverId);
  assert.match(both.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(both.books.map(book => [book.id, book.enabled, book.adultOnly]), [[first.id, true, false], [second.id, false, false]]);
  assert.deepEqual(Object.keys(both.books[0]).sort(), ['adultOnly', 'enabled', 'entries', 'id', 'name']);
  assert.equal(both.books[0].entries[0].content, '博物馆星期一闭馆。');
  assert.deepEqual(await pull(both.revision), { version: 1, serverId, revision: both.revision, unchanged: true });

  updateWorldInfo(store, second.id, { enabled: true });
  const enabled = await pull(both.revision);
  assert.notEqual(enabled.revision, both.revision);
  assert.equal(enabled.books[1].enabled, true);
  deleteWorldInfo(store, first.id, { confirmed: true });
  deleteWorldInfo(store, second.id, { confirmed: true });
  const empty = await pull(enabled.revision);
  assert.notEqual(empty.revision, enabled.revision);
  assert.deepEqual(empty.books, []);
  assert.equal(store.list('slot').length, 1);
  service.revoke(deviceId);
  assert.equal((await probe('/v1/world-info', token)).status, 401);
});
