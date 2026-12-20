import { hash, id } from './store.mjs';
import { applyWorldInfo, parseWorldInfo } from './world-info.mjs';
import { contextChars } from './images.mjs';

const kind = 'world_info';
const maxBooks = 32;
const defaultBudget = 12000;
export const maxWorldInfoFileBytes = 2 * 1024 * 1024;
const adultSource = /性高潮|露骨.{0,12}(?:情欲|性描写|性愛|性爱)|情色|色情|口交|阴蒂|陰蒂|淫叫|淫语|淫語|高潮后|japanese eromanga|\bnsfw\b/iu;

function summary(book) {
  return {
    id: book.id, name: book.name, enabled: book.enabled, adultOnly: book.adultOnly,
    entryCount: book.entries.length, activeCount: book.entries.filter(entry => !entry.disable && entry.content.trim()).length
  };
}

export function listWorldInfo(store) {
  return store.list(kind).map(summary);
}

export function importWorldInfo(store, payload) {
  const { name, content } = payload ?? {};
  if (typeof content !== 'string' || !content.trim()) throw new Error('请选择包含条目的世界书 JSON');
  if (Buffer.byteLength(content) > maxWorldInfoFileBytes) throw new Error('单本世界书不能超过 2 MB');
  if (name !== undefined && typeof name !== 'string') throw new Error('世界书名称无效');
  const filename = name?.split(/[\\/]/).at(-1).replace(/\.json$/iu, '').trim().slice(0, 120);
  const parsed = parseWorldInfo(content, filename);
  const digest = hash(parsed.entries);
  return store.transaction(() => {
    const current = store.list(kind);
    const duplicate = current.find(book => book.digest === digest);
    if (duplicate) return { book: summary(duplicate), duplicate: true };
    if (current.length >= maxBooks) throw new Error('已达 32 本世界书上限，请先移除不用的世界书');
    const book = store.put(kind, {
      ...parsed, id: id(), digest, enabled: true,
      adultOnly: parsed.entries.some(entry => adultSource.test(entry.comment + '\n' + entry.content))
    });
    return { book: summary(book) };
  });
}

export function updateWorldInfo(store, key, payload) {
  const book = store.get(kind, key);
  if (!book) throw new Error('世界书不存在');
  if (typeof payload?.enabled !== 'boolean') throw new Error('世界书启用状态无效');
  return { book: summary(store.put(kind, { ...book, enabled: payload.enabled })) };
}

export function deleteWorldInfo(store, key, payload) {
  if (payload?.confirmed !== true) throw new Error('请确认移除这本世界书');
  if (!store.get(kind, key)) throw new Error('世界书不存在');
  store.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run(kind, key);
  return { ok: true };
}

export function worldInfoBooks(store) {
  return store.list(kind).filter(book => book.enabled);
}

export function worldInfoSnapshot(store, knownRevision) {
  const books = store.list(kind).map(({ id, name, enabled, adultOnly, entries }) =>
    ({ id, name, enabled: enabled === true, adultOnly: adultOnly === true, entries }));
  const revision = hash(books);
  return knownRevision === revision ? { revision, unchanged: true } : { revision, books };
}

function snapshotFields(session) {
  const heading = '本会话人设（固定快照）：\n';
  const text = session.system?.find(row => row.role === 'system' && typeof row.content === 'string' && row.content.startsWith(heading))
    ?.content.slice(heading.length) ?? '';
  const fields = {};
  const sections = [...text.matchAll(/^(name|description|personality|scenario|creator_notes):[ \t]*/gm)];
  for (const [i, match] of sections.entries()) {
    fields[match[1]] = text.slice(match.index + match[0].length, sections[i + 1]?.index).trim();
  }
  fields.name ||= text.match(/^#[ \t]+([^\n]+)/m)?.[1]?.trim();
  fields.description ||= text;
  fields.creatorNotes = fields.creator_notes;
  fields.characterKey = session.personaKey;
  return fields;
}

export function withWorldInfo(messages, stats, books, { session, history, turnId, persona, personaIndex, adult = false, trigger = 'normal' }) {
  const enabled = books.filter(book => !book.adultOnly || adult);
  if (!enabled.length) return messages;
  const before = contextChars(messages);
  const limit = session.profile.maxContextChars ?? Infinity;
  const maxChars = Math.min(defaultBudget, limit - before);
  if (maxChars <= 0) return messages;
  const result = applyWorldInfo(messages, enabled, { history, turnId, persona: persona ?? snapshotFields(session), personaIndex, maxChars, trigger });
  if (!result.activated.length) return messages;
  const after = contextChars(result.messages);
  if (after > limit) return messages;
  const activeIds = new Set(result.activated.map(entry => entry.bookId));
  stats.worldInfo = {
    count: result.activated.length, books: enabled.filter(book => activeIds.has(book.id)).map(book => book.name),
    chars: after - before
  };
  return result.messages;
}
