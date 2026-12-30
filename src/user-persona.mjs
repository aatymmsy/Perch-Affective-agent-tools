import { decodeImage } from './images.mjs';
import { Preset } from './tavern-codecs.mjs';
import { resolvePersona } from './persona.mjs';
import { hash } from './store.mjs';

export function roleImageKey(input) {
  const source = Preset.roleSource(input);
  return source && hash(source);
}
export function slotRoleKey(slot, persona = resolvePersona(slot)) {
  if (persona.error) return null;
  if (persona.source === 'override') return roleImageKey(persona.text);
  return roleImageKey(slot.save.data.prompts?.[persona.key]);
}
export function readRoleImage(store, key) {
  const row = key && store.db.prepare('SELECT mime,image FROM role_images WHERE role=?').get(key);
  return row ? 'data:' + row.mime + ';base64,' + Buffer.from(row.image).toString('base64') : '';
}
export function saveRoleImage(store, key, url) {
  if (!key || !/^[a-f0-9]{64}$/.test(key)) throw new Error('请选择角色人设或填写人设覆盖后再添加角色图');
  if (url === '') return store.db.prepare('DELETE FROM role_images WHERE role=?').run(key);
  const {mime,data} = decodeImage(url,10);
  store.db.prepare('INSERT OR REPLACE INTO role_images VALUES(?,?,?)').run(key, mime, data);
}
export function chatPersona(store, key) {
  const user = readUserPersona(store);
  const roleImage = readRoleImage(store, key);
  return roleImage ? { ...user, roleImage } : user;
}
export function sessionChatPersona(store, session, includeImages = true) {
  // Don't load or base64-encode the two reference blobs on text-only turns.
  if (!includeImages) return store.db.prepare('SELECT description FROM user_persona WHERE id=1').get() || null;
  return chatPersona(store, sessionRoleKey(store, session));
}
export function hasSessionReferences(store, session) {
  if (store.db.prepare('SELECT 1 FROM user_persona WHERE id=1 AND image IS NOT NULL').get()) return true;
  const key = sessionRoleKey(store, session);
  return Boolean(key && store.db.prepare('SELECT 1 FROM role_images WHERE role=?').get(key));
}
function sessionRoleKey(store, session) {
  let key = session.roleImageKey;
  if (key === undefined) {
    // Pre-upgrade sessions only have a text snapshot. Never borrow the
    // replacement character's image when the original no longer matches.
    const slot = store.get('slot', session.slotId);
    const persona = slot && resolvePersona(slot);
    const heading = '本会话人设（固定快照）：\n';
    const text = session.system?.find(r => r.content?.startsWith?.(heading))?.content.slice(heading.length);
    if (persona && text === persona.text) key = slotRoleKey(slot, persona);
    else if (session.personaSource === 'override') key = roleImageKey(text);
  }
  return key;
}

// Store one global reference, independent of slot saves and message history.
export function readUserPersona(store) {
  const row = store.db.prepare('SELECT description,mime,image FROM user_persona WHERE id=1').get();
  if (!row) return null;
  return {
    description: row.description,
    image: row.image ? 'data:' + row.mime + ';base64,' + Buffer.from(row.image).toString('base64') : ''
  };
}

export function saveUserPersona(store, value) {
  if (typeof value?.description !== 'string' || value.description.length > 20000)
    throw new Error('用户人设应为不超过 20000 字的文字');
  const description = value.description.trim();
  // Omitting the image preserves it when only the text was edited.
  if (value.image === undefined) {
    store.db.prepare(`INSERT INTO user_persona(id,description) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET description=excluded.description`).run(description);
  } else {
    const image = value.image === '' ? null : decodeImage(value.image, 10);
    store.db.prepare('INSERT OR REPLACE INTO user_persona VALUES(1,?,?,?)')
      .run(description, image?.mime ?? null, image?.data ?? null);
  }
  if (!description) store.db.prepare('DELETE FROM user_persona WHERE id=1 AND image IS NULL').run();
}
