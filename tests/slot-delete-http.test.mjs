import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/server.mjs';

test('HTTP 删除必须二次确认，运行中拒绝；删除后配对和其他空间保留，最后空间可删且能重新新建', async t => {
  const root = mkdtempSync(join(tmpdir(), 'perch-delete-http-'));
  const app = await startApp({ root, port: 0, syncPort: 0 });
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const token = (await (await fetch(app.url)).text()).match(/name="agent-token" content="([^"]+)"/)[1];
  const request = async (path, body, authorized = true) => {
    const r = await fetch(app.url + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers: authorized ? { 'X-Agent-Token': token } : {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() };
  };
  const slot = app.store.list('slot')[0], other = app.store.createSlot('保留空间');
  app.store.updatePersona(slot.id, '测试人设');
  const session = (await request('/sessions', { slotId: slot.id })).body;
  app.store.put('device', { id: 'phone', name: '测试配对', tokenHash: 'kept' });
  const path = `/slots/${slot.id}/delete`;
  assert.equal((await request(path, { confirmed: true }, false)).status, 403);
  for (const body of [{}, { confirmed: false }, { confirmed: 'true' }]) assert.equal((await request(path, body)).status, 400);
  assert.ok(app.store.get('slot', slot.id));
  // A task may be present in the agent map before its stored status changes.
  app.agent.running.set(session.id, { abort() {}, finished: Promise.resolve() });
  try { assert.equal((await request(path, { confirmed: true })).status, 409); }
  finally { app.agent.running.delete(session.id); }
  assert.ok(app.store.get('slot', slot.id));
  const removed = await request(path, { confirmed: true });
  assert.equal(removed.status, 200); assert.equal(removed.body.id, slot.id); assert.ok(existsSync(removed.body.backup));
  assert.equal((await request(`/sessions/${session.id}`)).status, 404);
  const state = (await request('/state')).body;
  assert.deepEqual(state.slots.map(s => s.id), [other.id]);
  assert.ok(state.sync.devices.some(d => d.id === 'phone'));
  assert.equal((await request(path, { confirmed: true })).status, 404);
  assert.equal((await request(`/slots/${other.id}/delete`, { confirmed: true })).status, 200);
  assert.equal((await request('/state')).body.slots.length, 0);
  const next = await request('/slots', { name: '新的人设' });
  assert.equal(next.status, 200); assert.equal((await request('/sessions', { slotId: next.body.id })).status, 200);
});
