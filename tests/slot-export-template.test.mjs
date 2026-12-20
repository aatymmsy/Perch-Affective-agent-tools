import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store, hasSaveFile } from '../src/store.mjs';
import { resolvePersona } from '../src/persona.mjs';
import { startApp } from '../src/server.mjs';

const template = {
  custom: { data: { name: '角色名字', description: '在这里填写完整人设，包括身份、性格、与你的关系、说话方式等。' } },
};
function removeTestRoot(root) {
  const target = resolve(root), temp = resolve(tmpdir());
  assert.ok(target.startsWith(temp + '\\') || target.startsWith(temp + '/'));
  assert.ok(target.includes('perch-export-template-'));
  rmSync(target, { recursive: true, force: true });
}
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'perch-export-template-')), store = new Store(root);
  t.after(() => { store.close(); removeTestRoot(root); });
  return store;
}

test('新槽与旧空槽均导出可填写模板，存储、revision 和同步空槽判定不变；副本可独立修改', t => {
  const store = setup(t), fresh = store.createSlot('新建人设');
  const legacy = store.put('slot', {
    id: 'legacy-empty', phoneSlot: 8, name: '旧空槽', revision: 'original-revision', updatedAt: 1, persona: '',
    save: { version: '1.0.0', slotId: 8, data: { gameData: { version: '1.0.0' }, diary: [], prompts: {} } },
  });
  for (const slot of [fresh, legacy]) {
    const before = structuredClone(store.get('slot', slot.id));
    assert.equal(hasSaveFile(before.save), false);
    const exported = store.exportSave(slot.id);
    assert.deepEqual(exported, { ...before.save, data: { ...before.save.data, prompts: template } });
    exported.data.prompts.custom.data.description = '本次导出副本中的修改';
    exported.data.diary.push({ content: '仅修改副本' });
    assert.deepEqual(store.get('slot', slot.id), before);
    assert.equal(hasSaveFile(store.get('slot', slot.id).save), false);
    assert.deepEqual(store.exportSave(slot.id).data.prompts, template);
  }
});

test('已有真实人设和未知字段原样导出，返回数据与持久化存档相互独立', t => {
  const store = setup(t);
  const save = {
    version: '1.0.0', slotId: 5, customRoot: { keep: true },
    data: {
      gameData: { version: '1.0.0' }, diary: [{ content: '原日记', unknown: 7 }], extra: ['未知字段'],
      prompts: { authorCard: { spec: 'custom-spec', data: { name: '原角色', description: '原设定', extra: { nested: 1 } } } },
    },
  };
  const slot = store.importSave(save), before = structuredClone(store.get('slot', slot.id));
  const exported = store.exportSave(slot.id);
  assert.deepEqual(exported, save);
  assert.equal(Object.hasOwn(exported.data.prompts, 'custom'), false);
  exported.data.prompts.authorCard.data.extra.nested = 2;
  exported.customRoot.keep = false;
  assert.deepEqual(store.get('slot', slot.id), before);
});

test('填写导出模板后按原槽位重新导入，更新同一 UUID 并自动采用唯一人设卡', t => {
  const store = setup(t), slot = store.createSlot('我的空间');
  const save = store.exportSave(slot.id);
  save.data.prompts.custom.data.name = '小晴';
  save.data.prompts.custom.data.description = '我是小晴，喜欢轻松聊天。';
  const imported = store.importSave(save);
  assert.equal(imported.id, slot.id);
  assert.equal(store.list('slot').length, 1);
  assert.equal(imported.phoneSlot, slot.phoneSlot);
  const persona = resolvePersona(imported);
  assert.equal(persona.key, 'custom');
  assert.equal(persona.source, 'single');
  assert.match(persona.text, /小晴，喜欢轻松聊天/);
  assert.doesNotMatch(persona.text, /在这里填写完整人设/);
});

test('HTTP 新建槽位后直接导出即有角色名和完整人设填写位置，导出不写回占位槽', async t => {
  const root = mkdtempSync(join(tmpdir(), 'perch-export-template-'));
  const app = await startApp({ root, port: 0, syncPort: 0 });
  t.after(async () => { await app.close(); removeTestRoot(root); });
  const token = (await (await fetch(app.url)).text()).match(/name="agent-token" content="([^"]+)"/)[1];
  const api = async (path, body) => {
    const response = await fetch(app.url + '/api' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'X-Agent-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const slot = await api('/slots', { name: '导出测试' });
  const before = structuredClone(app.store.get('slot', slot.id));
  const save = await api(`/slots/${slot.id}/export`);
  assert.equal(save.slotId, slot.phoneSlot);
  assert.deepEqual(save.data.prompts, template);
  assert.deepEqual(app.store.get('slot', slot.id), before);
  assert.equal(hasSaveFile(app.store.get('slot', slot.id).save), false);
});
