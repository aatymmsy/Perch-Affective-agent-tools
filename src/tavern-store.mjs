// A card and its selected transcript travel with the slot. Secrets and the
// reusable preset library stay out of slot snapshots, like the Android records.
import { Card, Preset, History } from './tavern-codecs.mjs';
import { tavernCardKey, tavernSettingsKey, tavernUser } from './persona.mjs';
import { createSession } from './prompts.mjs';
import { hash, id } from './store.mjs';

const presetKind = 'tavern_preset';
const selectionId = 'desktop-tavern-preset';
const selected = store => store.get('preference', selectionId);
const remember = (store, presetId) => store.put('preference', { id: selectionId, presetId });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
const atomic = (store, fn) => store.db.isTransaction ? fn() : store.transaction(fn);
function resolveSlot(store, slotOrId) {
  const slot = typeof slotOrId === 'string' ? store.get('slot', slotOrId) : slotOrId;
  if (!slot?.save?.data) throw new Error('槽位不存在');
  return slot;
}

export function listTavernPresets(store) { return store.list(presetKind); }
export function saveTavernPreset(store, key, draft) {
  key ||= id();
  if (!validId(key)) throw new Error('预设编号无效');
  return store.put(presetKind, { id: key, preset: Preset.normalize(draft) });
}

// Device IDs are local. Reuse an identical preset, never overwrite a different
// library entry just because a name or an ID happens to match.
export function applySyncedPreset(store, value) {
  if (value === null) return remember(store, '');
  const preset = Preset.normalize(value);
  const existing = listTavernPresets(store).find(row => hash(row.preset) === hash(preset));
  remember(store, existing?.id || saveTavernPreset(store, null, preset).id);
}
function legacyKey(slot) {
  const prompts = slot.save?.data?.prompts;
  return prompts?.[tavernSettingsKey]?.presetId ?? prompts?.[tavernCardKey]?.meiju?.presetId;
}

// Older versions had no selection timestamp. Pick a usable legacy selection
// once, without rewriting mobile saves. An explicit default is durable too.
export function initializeDesktopPreset(store) {
  if (selected(store)) return;
  const slots = store.list('slot').sort((a, b) => b.updatedAt - a.updatedAt);
  for (const slot of slots) {
    const key = legacyKey(slot);
    if (validId(key) && store.get(presetKind, key)) return remember(store, key);
  }
}

export function desktopPreset(store, slot) {
  const preference = selected(store);
  if (!preference && !slot) return null;
  const key = preference?.presetId ?? legacyKey(slot);
  const entry = validId(key) ? store.get(presetKind, key) : null;
  return { presetId: entry?.id || '', preset: entry?.preset ?? null, missingPreset: Boolean(key && !entry) };
}

export function deleteTavernPreset(store, key) {
  if (!validId(key) || !store.get(presetKind,key)) throw new Error('预设不存在');
  return atomic(store, () => {
    store.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run(presetKind,key);
    if (selected(store)?.presetId === key) remember(store, '');
    return { ok: true, id: key };
  });
}
function savedPreset(store, key) {
  if (key == null || key === '') return '';
  if (!validId(key) || !store.get(presetKind,key)) throw new Error('预设不存在，请重新选择');
  return key;
}
export function selectTavernPreset(store, slotId, key, user) {
  return atomic(store, () => {
    const slot = resolveSlot(store,slotId);
    if (store.chatBranches.slotActive(slot.id) || store.list('session').some(s => s.slotId === slot.id && s.status === 'running'))
      throw new Error('请等待当前槽位完成生成后再修改预设');
    const presetId = savedPreset(store,key);
    remember(store, presetId);
    if (user !== undefined) {
      const prompts = slot.save.data.prompts ??= {};
      prompts[tavernSettingsKey] = { ...prompts[tavernSettingsKey], user: String(user).trim() || '用户' };
      store.put('slot', { ...slot, updatedAt: Date.now(), revision: id() });
    }
    return getTavern(store, slot);
  });
}

function validateArchive(archive) {
  if (!object(archive) || !Array.isArray(archive.rows) || !archive.rows.length
      || !Array.isArray(archive.summaries) || !Array.isArray(archive.states)) throw new Error('酒馆聊天存档不完整');
  let prev = -1;
  for (const row of archive.rows) {
    if (!Number.isSafeInteger(row?.floor) || row.floor <= prev || !['user','assistant'].includes(row.role) ||
        typeof row.content !== 'string' || !row.content.trim()) throw new Error('酒馆消息或楼层编号无效');
    prev = row.floor;
  }
  const last = History.lastFloor(archive);
  if (!Number.isSafeInteger(last) || last < prev || !Number.isSafeInteger(archive.boundary) ||
      archive.boundary < -1 || archive.boundary > last) throw new Error('最后已总结楼层超出存档范围');
  if (archive.states.some(s => !object(s)) || archive.summaries.some(s => !object(s) ||
      (s.ranges != null && (!Array.isArray(s.ranges) || s.ranges.some(r => !object(r)))))) throw new Error('存档记忆字段错误');
  return archive;
}

export function parseTavernRecord(record) {
  const data = Card.parse(record).data;
  const archive = record.meiju?.archive == null ? null : validateArchive(record.meiju.archive);
  return { data, archive };
}

export function localBookList(slot) {
  const record = slot.save.data.prompts?.[tavernCardKey];
  return { revision:slot.revision, books:Card.localBooks(record).map(({source, ...info})=>info) };
}

export function updateLocalBook(store, slotId, { revision, key, enabled }) {
  return store.transaction(()=>{
    const slot = resolveSlot(store, slotId);
    if (slot.revision !== revision) throw Error('角色卡或存档已变化，请重新读取世界书');
    const record = slot.save.data.prompts?.[tavernCardKey];
    Card.setBook(record, key, enabled);
    slot.revision=id();
    slot.updatedAt=Date.now();
    store.put('slot',slot);
    return localBookList(slot);
  });
}

// The same card can travel in a numbered save or in an independent space.
// Merge only switches, never replace the actual books with a peer's copy.
export function bookSignature(record) {
  return record?.data ? hash(globalThis.MeijuSyncEngine.stable([record.data,record.meiju?.books||[]])) : null;
}
export function mergeBookPrefs(record, prefs) {
  if (!prefs || !record?.data) return false;
  let changed=false;
  for (const {key} of Card.localBooks(record)) {
    const item=prefs[key], previous=record.meiju?.bookPrefs?.[key];
    if (typeof item?.enabled!=='boolean' || !Number.isSafeInteger(item.timestamp) || item.timestamp<=0) continue;
    if (item.timestamp > (previous?.timestamp||0) ||
        item.timestamp===previous?.timestamp && previous.enabled && !item.enabled) {
      Card.setBook(record, key, item.enabled, item.timestamp);
      changed=true;
    }
  }
  return changed;
}

export function getTavern(store, slotOrId) {
  const slot = resolveSlot(store,slotOrId), prompts = slot.save.data.prompts || {};
  const record = prompts[tavernCardKey], meta = record?.meiju || {};
  const { data, archive } = record ? parseTavernRecord(record) : { data:null, archive:null };
  // Never resume a previous character's transcript after replacing a slot.
  // Changing the selected preset or the user's display name is not a new import.
  const identity = data ? hash([data, archive]) : null;
  return {
    slot: slot.id, data, spec: record?.spec, identity, user: tavernUser(slot),
    greeting: meta.greeting ?? -1, withBook: meta.withBook !== false,
    books: Card.localBooks(record).filter(b=>b.key!=='embedded' && b.enabled).map(b=>b.source), archive,
    ...desktopPreset(store, slot)
  };
}

export function createTavernSlot(store, draft, config = {}, tools = []) {
  if (!object(draft?.data)) throw new Error('请选择角色卡');
  const { data } = Card.parse(draft.data);
  const archive = draft.archive == null ? null : validateArchive(draft.archive);
  const greetings = [data.first_mes, ...data.alternate_greetings].filter(s => s?.trim());
  const greeting = archive ? -1 : draft.greeting ?? (greetings.length ? 0 : -1);
  if (!Number.isInteger(greeting) || greeting < -1 || greeting >= greetings.length) throw new Error('开场白编号无效');
  const books = draft.books ?? [];
  if (!Array.isArray(books) || books.some(b => !object(b) || !b.entries) ||
      books.length + Number(draft.withBook !== false && !!data.character_book?.entries) > 32) throw new Error('关联世界书无效或超过 32 本');
  return atomic(store, () => {
    const packed = draft.preset ?? draft.packedPreset;
    const newKey = packed && validId(draft.presetId) && !store.get(presetKind,draft.presetId) ? draft.presetId : null;
    const presetId = packed ? saveTavernPreset(store, newKey, packed).id : savedPreset(store,draft.presetId);
    if (packed || draft.presetId !== undefined) remember(store, presetId);
    const meiju = { user: String(draft.user ?? archive?.user ?? '').trim(), greeting, presetId };
    if (draft.withBook === false) meiju.withBook = false;
    if (archive) meiju.archive = archive;
    if (books.length) meiju.books = books;
    const v3 = draft.spec === 'chara_card_v3';
    const record = { spec: v3 ? 'chara_card_v3' : 'chara_card_v2', spec_version: v3 ? '3.0' : '2.0', data, meiju };
    const slot = store.createSlot(data.name.slice(0,100), { localOnly: true, prompts: { [tavernCardKey]: record } });
    const session = createSession(store, slot.id, config, tools);
    return { slot, session };
  });
}

// A slot owns one original transcript. Only its short editable tail enters the
// first desktop session. Later conversations inherit the selected branch limit.
export function rememberTavernEnd(store, session) {
  if (!session.tavernIdentity) return;
  const key = session.slotId + ':' + session.tavernIdentity;
  const owner = store.get('tavern_seed',key)?.sessionId;
  // Later sessions have their own branch state, but don't own the imported
  // rows. Editing a later conversation must not reopen a discarded ending.
  if (owner && owner !== session.id) return;
  store.put('tavern_seed', { id: key, slotId: session.slotId, sessionId: session.id, end: session.tavernEnd });
}
export function seedTavernSession(store, session, slotOrId = session.slotId) {
  if (session.personaKey !== tavernCardKey) {
    if (session.personaSource === 'override') session.localBookIdentity = getTavern(store, slotOrId).identity;
    return store.put('session', session);
  }
  return atomic(store, () => {
    const current = getTavern(store, slotOrId);
    const { data, archive, identity, greeting, user } = current;
    if (!data) throw new Error('酒馆角色卡不存在');
    session.tavernIdentity = identity;
    const previous = store.get('tavern_seed',session.slotId + ':' + identity);
    if (previous) {
      if (archive) session.tavernEnd = previous.end ?? History.lastFloor(archive);
    } else {
      if (archive) {
        const journal = { sessionId: session.id };
        History.seed(journal, archive);
        session.tavernEnd = journal.tavernEnd;
        session.title = data.name + ' · 酒馆续聊';
        for (const { id: ignored, ...message } of journal.messages) store.append(session.id,message);
      } else {
        const greetings = [data.first_mes, ...data.alternate_greetings].filter(s => s?.trim());
        const text = Card.expand(greetings[greeting] || '', { character: data.name, user });
        if (text) store.append(session.id,{ role: 'assistant', content: text });
      }
      rememberTavernEnd(store, session);
    }
    return store.put('session', session);
  });
}
