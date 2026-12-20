import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { LocalVoice } from '../src/local-voice.mjs';
import { Store } from '../src/store.mjs';
import { SyncService } from '../src/sync.mjs';
import { startApp } from '../src/server.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'local-voice-'));
  return root;
}
test('语音进程复用、按序合成、取消后不交付、退出时不静默重做', async t => {
  const root = setup(t), worker = join(root, 'worker'), sent = []; let child, starts = 0;
  writeFileSync(worker, 'fixture');
  writeFileSync(join(root, 'local-voice.json'), JSON.stringify({ enabled: true, python: process.execPath, worker }));
  const voice = new LocalVoice(root, { spawnWorker: () => {
    starts++; child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin = new Writable({ write(data, enc, cb) { sent.push(JSON.parse(String(data))); cb(); } });
    child.kill = () => child.emit('exit', 0); return child;
  } }); t.after(() => { voice.close(); rmSync(root, { recursive: true, force: true }); });
  const a = voice.submit('phone-a', '第一句。'), b = voice.submit('phone-a', '第二句。');
  assert.equal(starts, 1); assert.deepEqual(sent.map(x => x.text), ['第一句。']);
  assert.equal(voice.get('phone-b', a.id), null);
  voice.cancel('phone-a', a.id);
  child.stdout.write(JSON.stringify({ id: a.id, path: worker, seconds: 1 }) + '\n');
  await new Promise(r => setImmediate(r));
  assert.equal(voice.get('phone-a', a.id).status, 'cancelled');
  assert.equal(voice.get('phone-a', a.id).path, undefined);
  assert.deepEqual(sent.map(x => x.text), ['第一句。', '第二句。']); assert.equal(starts, 1);
  child.emit('exit', 1);
  assert.equal(voice.get('phone-a', b.id).status, 'error'); assert.equal(sent.length, 2);
  assert.throws(() => voice.submit('phone-a', 'x'.repeat(161)), /160/);
});
test('语音接口强制配对且隔离设备，鉴权音频不暴露文件路径', async t => {
  const root = setup(t), store = new Store(root), calls = [];
  const path = join(root, 'test.wav'); writeFileSync(path, 'RIFF-local-fixture');
  const job = { id: '12345678-1234-1234-1234-123456789abc', status: 'done', path };
  let owner;
  const voice = { info: () => ({ available: true }), submit: (id, text) => { owner = id; calls.push(text); return { id: job.id, status: 'queued' }; }, get: (id, key) => id === owner && key === job.id ? job : null, view: j => ({ id: j.id, status: j.status }) };
  const sync = new SyncService(store, { voice }); await sync.start(0);
  t.after(async () => { await sync.stop(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + sync.port;
  const req = (p, token, body) => fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  async function pair() { const code = sync.renewPin().pairingCode; return (await (await req('/v1/pair', '', { code })).json()).token; }
  assert.equal((await req('/v1/voice', '')).status, 401);
  const a = await pair(), b = await pair();
  assert.equal((await req('/v1/voice', a, { text: '测试' })).status, 202); assert.deepEqual(calls, ['测试']);
  assert.equal((await req('/v1/voice/' + job.id, b)).status, 404);
  const result = await (await req('/v1/voice/' + job.id, a)).json(); assert.equal(result.path, undefined);
  const audio = await req('/v1/voice/' + job.id + '/audio', a); assert.equal(audio.headers.get('content-type'), 'audio/wav'); assert.equal(await audio.text(), 'RIFF-local-fixture');
});
test('用户开启同步后重启自动恢复，明确关闭后保持关闭', async t => {
  const root = setup(t);
  let app = await startApp({ root, port: 0, syncPort: 0 });
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  async function api(action) { const html = await (await fetch(app.url)).text(), token = html.match(/name="agent-token" content="([^"]+)"/)[1]; return (await fetch(app.url + '/api/sync', { method: 'POST', headers: { 'X-Agent-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) })).json(); }
  await api('start'); assert.equal(app.sync.info().enabled, true); await app.close();
  app = await startApp({ root, port: 0, syncPort: 0 }); assert.equal(app.sync.info().enabled, true);
  await api('stop'); await app.close();
  app = await startApp({ root, port: 0, syncPort: 0 }); assert.equal(app.sync.info().enabled, false); await app.close();
});
