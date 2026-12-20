import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/server.mjs';
import { validateImage } from '../src/images.mjs';

test('用户参考图按二进制限制 10 MiB，拒绝过大或伪造的图片，失败保留原设置', async t => {
  const root = mkdtempSync(join(tmpdir(), 'meiju-reference-'));
  const app = await startApp({ root, port:0, syncPort:0 });
  t.after(async () => { await app.close(); rmSync(root, {recursive:true,force:true}); });
  const html = await (await fetch(app.url)).text();
  const headers = { 'X-Agent-Token': html.match(/name="agent-token" content="([^"]+)"/)[1] };
  const api = (path, body) => fetch(app.url + '/api' + path, {headers,
    ...(body === undefined ? {} : { method:'POST', body:JSON.stringify(body) })});
  const [slot] = app.store.list('slot');
  const path = '/slots/' + slot.id + '/persona';
  const write = (description,image) => api(path,{ userPersona:{description,image} });
  const bytes = 10 * 1024 * 1024;
  const png = Buffer.alloc(bytes+1);
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64').copy(png);
  const image = 'data:image/png;base64,' + png.subarray(0,bytes).toString('base64');
  assert.throws(() => validateImage(image), /4 MiB/);
  assert.equal((await write('旧的用户设定', image)).status,200);
  const row = () => app.store.db.prepare('SELECT description,length(image) AS size FROM user_persona').get();
  assert.equal(row().size, bytes);
  assert.equal((await write('超大图片','data:image/png;base64,'+png.toString('base64'))).status,400);
  assert.equal((await write('无效','data:image/jpeg;base64,AAAA')).status,400);
  assert.equal((await write('超'.repeat(20001),'')).status,400);
  assert.equal((await api(path, {persona:'角色', personaKey:'不存在', userPersona:{description:'失败',image:''}})).status,400);
  assert.equal(row().description,'旧的用户设定');
  assert.equal((await write('新的用户设定')).status,200);
  assert.equal(row().size,bytes);
  assert.deepEqual(app.store.get('slot', slot.id),slot);
  for (const route of ['/state',path,'/slots/'+slot.id+'/export']) {
    assert.doesNotMatch(await (await api(route)).text(),/用户设定|data:image/);
  }
  assert.equal((await write('新的用户设定','')).status,200);
  assert.equal(row().size,null);
  assert.equal((await write('')).status,200);
  assert.equal(row(),undefined);
});
