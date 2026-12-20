import { hash } from './store.mjs';
import { desktopPreset, applySyncedPreset } from './tavern-store.mjs';
import { Preset } from './tavern-codecs.mjs';
import { readUserPersona, saveUserPersona, readRoleImage, saveRoleImage } from './user-persona.mjs';

function read(store, kind, role) {
  if (kind === 'role') {
    const image = readRoleImage(store, role);
    return image ? {image} : null;
  }
  if (kind === 'persona') return readUserPersona(store);
  const current = desktopPreset(store);
  if (current?.missingPreset) throw new Error('电脑启用的酒馆预设缺失，请重新选择');
  return current?.preset ? Preset.normalize(current.preset) : null;
}

// A content revision is independent of local row IDs and wall clocks. Only
// transfer a reference image or prompt list if the two revisions differ.
export function syncChatSetting(store, serverId, kind, body) {
  if (kind === 'roles' && body?.action === 'list') {
    return {serverId, keys:store.db.prepare('SELECT role FROM role_images').all().map(row => row.role)};
  }
  if (kind === 'role' && !/^[a-f0-9]{64}$/.test(body?.role || '')) throw new Error('角色编号无效');
  if (!['persona','preset','role'].includes(kind) || !['inspect','download','upload'].includes(body?.action))
    throw new Error('聊天设置同步操作无效');
  return store.transaction(() => {
    const value = read(store, kind, body.role);
    const revision = hash(value);
    const meta = { serverId, revision, empty: value === null, name: kind === 'preset' ? value?.name : undefined };
    if (kind === 'persona' && value) {
      meta.chars = value.description.length;
      meta.hasImage = Boolean(value.image);
    }
    if (body.action === 'inspect') return meta;
    if (body.serverId !== serverId || body.expected !== revision)
      throw Object.assign(new Error('电脑设置已变化，请重新同步'), { status: 409 });
    if (body.action === 'download') return { ...meta, value };
    if (!Object.hasOwn(body, 'value')) throw new Error('缺少要同步的设置');
    if (kind === 'role') {
      saveRoleImage(store, body.role, body.value === null ? '' : body.value?.image);
    } else if (kind === 'persona') {
      if (body.value !== null && typeof body.value?.image !== 'string') throw new Error('用户设定不完整');
      saveUserPersona(store, body.value ?? { description: '', image: '' });
    } else applySyncedPreset(store, body.value);
    const saved = hash(read(store, kind, body.role));
    if (saved !== body.revision) throw new Error('设置内容校验失败，已保留电脑原设置');
    return { serverId, revision: saved };
  });
}
