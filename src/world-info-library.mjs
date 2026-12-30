import { hash, id } from './store.mjs';
import { applyWorldInfo, parseWorldInfo } from './world-info.mjs';
import { contextChars } from './images.mjs';

const kind = 'world_info';
const maxBooks = 32;
export const maxWorldInfoFileBytes = 16 * 1024 * 1024;
function summary(book) {
  return {
    id: book.id, name: book.name, enabled: book.enabled,
    entryCount: book.entries.length, activeCount: book.entries.filter(entry => !entry.disable && entry.content.trim()).length
  };
}

export function listWorldInfo(store) {
  return store.list(kind).map(summary);
}

export function importWorldInfo(store, payload) {
  const { name, content } = payload ?? {};
  if (typeof content !== 'string' || !content.trim()) throw new Error('请选择包含条目的世界书 JSON');
  if (Buffer.byteLength(content) > maxWorldInfoFileBytes) throw new Error('单本世界书不能超过 16 MB');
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
      ...parsed, id: id(), digest, enabled: true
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
  // v1 phone clients require this field. Neutralize obsolete flags on existing records too.
  const books = store.list(kind).map(({ id, name, enabled, entries }) =>
    ({ id, name, enabled: enabled === true, adultOnly: false, entries }));
  const revision = hash(books);
  return knownRevision === revision ? { revision, unchanged: true } : { revision, books };
}

export function snapshotFields(session) {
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

export function withWorldInfo(messages, stats, books, { session, history, turnId, persona, personaIndex, trigger = 'normal' }, render = rows => rows) {
  const enabled = books.filter(book => book.enabled !== false);
  if (!enabled.length) return render(messages);
  const before = contextChars(messages);
  const limit = session.profile.maxContextChars ?? Infinity;
  const options = { history, turnId, persona: persona ?? snapshotFields(session), personaIndex, trigger };
  const match = maxChars => applyWorldInfo(messages, enabled, { ...options, maxChars });
  let result = match(Math.max(0, limit - before));
  if (!result.activated.length) return render(messages);
  let rows = render(result.messages);
  // Presets, character sections and reference images are positioned after
  // matching. On overflow, reserve their space and retry with whole entries.
  if (contextChars(rows) > limit) {
    const base = render(messages);
    result = match(Math.max(0, limit - contextChars(base)));
    if (!result.activated.length) return base;
    rows = render(result.messages);
    if (contextChars(rows) > limit) return base;
  }
  const activeIds = new Set(result.activated.map(entry => entry.bookId));
  stats.worldInfo = {
    count: result.activated.length, books: enabled.filter(book => activeIds.has(book.id)).map(book => book.name),
    chars: contextChars(result.messages) - before
  };
  return rows;
}
