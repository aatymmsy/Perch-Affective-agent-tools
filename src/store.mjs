import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { validatePersonaKey, tavernCardKey } from './persona.mjs';
import { parseTavernRecord } from './tavern-store.mjs';
import { ChatBranches } from './chat-branches.mjs';
import { validDiaryTimestamp } from './diary-format.mjs';
import '../public/sync-engine.js';

export const id = () => randomUUID();
export const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
export const hasSaveFile = save => Boolean(save?.data && (Object.keys(save.data.gameData || {}).some(k => k !== 'version') || save.data.diary?.length || Object.keys(save.data.prompts || {}).length));
export const phoneSlotNumber = slot => {
  const number = Object.hasOwn(slot, 'phoneSlot') ? slot.phoneSlot : slot.save?.slotId;
  return Number.isInteger(number) && number >= 1 && number <= 10 ? number : null;
};
export function atomicJSON(path, value) {
  const temp = `${path}.${id()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(temp, path);
  try { chmodSync(path, 0o600); } catch {}
}
export function validateSave(save) {
  if (!save || typeof save !== 'object' || Array.isArray(save) || !save.data?.gameData || typeof save.data.gameData !== 'object' || Array.isArray(save.data.gameData)) throw new Error('不是可识别的空间文件，原文件未改动');
  if (save.data.diary !== undefined && !Array.isArray(save.data.diary)) throw new Error('存档 diary 字段应为数组');
  if (save.data.diary?.some(d => !d || typeof d !== 'object' || (d.content != null && typeof d.content !== 'string'))) throw new Error('存档中的日记格式无效');
  if (save.data.prompts != null && (typeof save.data.prompts !== 'object' || Array.isArray(save.data.prompts))) throw new Error('存档 prompts 字段应为对象');
  const card = save.data.prompts?.[tavernCardKey];
  if (card != null) parseTavernRecord(card);
  return save;
}
export class Store {
  constructor(root) {
    this.root = root;
    this.subscribers = new Set();
    for (const sub of ['', 'backups', 'files']) mkdirSync(join(root, sub), { recursive: true });
    this.db = new DatabaseSync(join(root, 'agent.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS docs (kind TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS role_images (role TEXT PRIMARY KEY, mime TEXT NOT NULL, image BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS user_persona (id INTEGER PRIMARY KEY CHECK(id=1), description TEXT NOT NULL, mime TEXT, image BLOB);
      CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS message_session ON messages(session,seq);
      CREATE TABLE IF NOT EXISTS usages (seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, json TEXT NOT NULL);`);
    this.chatBranches = new ChatBranches(this);
    for (const session of this.list('session')) if (session.status === 'running') this.put('session', { ...session, status: 'interrupted', error: '上次运行中断，可重试；已完成工具不会自动重做' });
  }
  subscribe(listener) { this.subscribers.add(listener); return () => this.subscribers.delete(listener); }
  notify(change) { for (const listener of this.subscribers) { try { listener(change); } catch {} } }
  close() { for (const stage of this.chatBranches.stages.values()) stage.rollback(); this.notify({ kind: 'close' }); this.db.close(); }
  get(kind, key) {
    for (let n = 0; n < 16; n++) {
      const r = this.db.prepare('SELECT json FROM docs WHERE kind=? AND id=?').get(kind, key);
      if (r) return JSON.parse(r.json);
      if (kind !== 'slot') return null;
      const alias = this.get('slot_alias', key); if (!alias) return null;
      key = alias.targetId;
    }
    throw new Error('槽位映射异常，请从备份恢复');
  }
  list(kind) { return this.db.prepare('SELECT json FROM docs WHERE kind=? ORDER BY rowid').all(kind).map(r => JSON.parse(r.json)); }
  put(kind, value) { this.db.prepare('INSERT INTO docs VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET json=excluded.json').run(kind, value.id, JSON.stringify(value)); if (kind === 'slot') this.notify({ kind, id: value.id }); return value; }
  transaction(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const value = fn(); this.db.exec('COMMIT'); return value; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  append(session, message) { return this.chatBranches.append(session, message); }
  messages(session) { return this.chatBranches.messages(session); }
  lastChatMessageId(session) { return this.chatBranches.lastMessageId(session); }
  usage(session, usage) { return this.chatBranches.usage(session, usage); }
  usages(session) { return this.chatBranches.usages(session); }
  chatView(session) { return this.chatBranches.view(session); }
  chatRevision(session) { return this.chatBranches.revision(session); }
  beginChatVariant(session, options) { return this.chatBranches.begin(session, options); }
  selectChatVariant(session, options) { return this.chatBranches.select(session, options); }
  clearFailedDiary(session, request) { return this.chatBranches.clearFailedDiary(session, request); }
  hasChatBranches(session) { return this.chatBranches.has(session); }
  hasActiveChatStage(session) { return this.chatBranches.active(session); }
  deleteChatBranches(session) {
    this.db.prepare("DELETE FROM docs WHERE kind='chat_history_cache' AND id=?").run(session);
    return this.chatBranches.remove(session);
  }
  createSlot(name = '新存档', { localOnly = false, prompts = {} } = {}) {
    const slotId = id();
    let phoneSlot = null;
    if (!localOnly) {
      const used = new Set(this.list('slot').map(phoneSlotNumber));
      phoneSlot = Array.from({ length: 10 }, (_, i) => i + 1).find(n => !used.has(n)) || null;
    }
    return this.put('slot', { id: slotId, phoneSlot, name, revision: id(), updatedAt: Date.now(), persona: '', save: { version: '1.0.0', slotId: phoneSlot, data: { gameData: { version: '1.0.0' }, diary: [], prompts } } });
  }
  exportSave(slotId) {
    const slot = this.get('slot', slotId); if (!slot) throw new Error('槽位不存在');
    const save = structuredClone(slot.save);
    // Keep instructional text in the downloaded copy: storing it as a real
    // card would make an empty desktop slot appear occupied during sync.
    if (!hasSaveFile(save)) save.data.prompts = {
      custom: { data: { name: '角色名字', description: '在这里填写完整人设，包括身份、性格、与你的关系、说话方式等。' } }
    };
    return save;
  }
  backup(slot, reason) {
    const path = join(this.root, 'backups', `${slot.id}-${Date.now()}-${id()}.json`);
    atomicJSON(path, { reason, slot });
    return path;
  }
  // Older desktop workspaces reserved a phone number before any mobile
  // game was imported. A diary, persona or conversation does not supply the
  // missing game state. Sync them as independent chats, separate from numbered game saves.
  isDesktopPlaceholder(slot) {
    const data = slot?.save?.data, game = data?.gameData;
    if (game?.version !== '1.0.0' || Object.keys(game).length !== 1) return false;
    if (hasSaveFile(slot.save) || slot.persona || slot.personaKey ||
        data.localMemory?.records?.length || data.localMemory?.forgotten?.length) return true;
    // Empty sessions are created automatically on selection. An actual
    // conversation must stay attached to its original desktop workspace.
    return !!this.db.prepare(`SELECT 1 FROM docs d
      WHERE kind IN ('session','diary','memory','chat_history_index') AND json_extract(json,'$.slotId')=?
        AND (kind!='session' OR EXISTS (SELECT 1 FROM messages WHERE session=d.id)
             OR EXISTS (SELECT 1 FROM chat_heads WHERE session=d.id)) LIMIT 1`).get(slot.id);
  }
  phoneSyncTarget(number) {
    const matches = this.list('slot').filter(s => phoneSlotNumber(s) === number);
    if (matches.length > 1) throw new Error(`电脑槽位 ${number} 存在多个独立存档，已保留，需先在电脑区分槽位号`);
    const [slot] = matches;
    if (!slot) return {};
    if (this.chatBranches.slotActive(slot.id) || this.db.prepare(
      "SELECT 1 FROM docs WHERE kind='session' AND json_extract(json,'$.slotId')=? AND json_extract(json,'$.status')='running' LIMIT 1"
    ).get(slot.id)) throw new Error('该槽位仍有生成中的会话，请等待完成后同步');
    if (this.isDesktopPlaceholder(slot)) return { local:slot };
    return hasSaveFile(slot.save) ? { old:slot } : { empty:slot };
  }
  detachDesktopPlaceholder(slot, incoming) {
    // Called within the same transaction as creation of the phone slot.
    // Only an actual mobile save may claim the reserved number.
    const data = incoming.data, game = data.gameData;
    if (game.version !== '1.0.0' || !Number.isFinite(game.characterStats?.affection) ||
        !Number.isFinite(game.playerProgress?.coins) || !game.characterSystemData || !game.timeSystem ||
        !game.inventory || !game.shopSystem || game.characterSystemData.currentPersonaPackId ||
        !Array.isArray(data.diary) || !data.prompts || Object.entries(data.prompts).some(([key,value]) =>
          !key || key.length > 150 || !value || typeof value !== 'object' || Array.isArray(value)))
      throw new Error('来源不是完整的手机存档，已保留电脑空间');
    this.backup(slot, 'before-mobile-slot-detach');
    this.put('slot', { ...slot, phoneSlot:null, save:{...slot.save, slotId:null}, revision:id(), updatedAt:Date.now() });
  }
  deleteSlot(slotId) {
    const slot = this.get('slot', slotId); if (!slot) throw new Error('槽位不存在');
    const slotIds = new Set([slot.id]), aliases = this.list('slot_alias');
    // Old UUIDs may still appear in records imported before duplicate repair.
    // Follow reverse links as well, so no alias can revive a deleted space.
    let changed;
    do {
      changed = false;
      for (const alias of aliases) if (slotIds.has(alias.targetId) && !slotIds.has(alias.id)) {
        slotIds.add(alias.id); changed = true;
      }
    } while (changed);
    const sessions = this.list('session').filter(s => slotIds.has(s.slotId));
    if (sessions.some(s => s.status === 'running' || this.hasActiveChatStage(s.id))) throw new Error('该槽位仍有生成中的会话，请停止或等待完成后删除');
    const sessionIds = new Set(sessions.map(s => s.id));
    const backup = join(this.root, 'backups', `before-slot-delete-${Date.now()}-${id()}.sqlite`);
    // Slot-only JSON backups omit messages and independent memory records.
    // Never begin deleting unless the complete database has been backed up.
    this.db.prepare('VACUUM INTO ?').run(backup);
    const result = this.transaction(() => {
      const removeMessages = this.db.prepare('DELETE FROM messages WHERE session=?');
      const removeUsages = this.db.prepare('DELETE FROM usages WHERE session=?');
      for (const session of sessions) { this.deleteChatBranches(session.id); removeMessages.run(session.id); removeUsages.run(session.id); }
      const associated = new Set(['session', 'memory', 'diary', 'diary_summary', 'diary_summary_status', 'artifact', 'approval', 'conflict', 'work_event', 'work_question', 'tavern_seed',
        'chat_history_cache', 'chat_history_index', 'chat_history_messages']);
      const removeDoc = this.db.prepare('DELETE FROM docs WHERE kind=? AND id=?');
      for (const { kind, id: key, json } of this.db.prepare('SELECT kind,id,json FROM docs').all()) {
        const value = JSON.parse(json);
        const remove = kind === 'slot' && key === slot.id
          || kind === 'slot_alias' && slotIds.has(key)
          || kind === 'memory_tombstone' && [...slotIds].some(keyPrefix => key.startsWith(`${keyPrefix}:`))
          || associated.has(kind) && (slotIds.has(value.slotId) || sessionIds.has(value.sessionId) || kind === 'session' && sessionIds.has(key));
        if (remove) removeDoc.run(kind, key);
      }
      // Historical archives, device pairings, and generated files stay intact.
      return { ok: true, id: slot.id, name: slot.name, backup };
    });
    this.notify({ kind: 'slot', id: slot.id });
    return result;
  }
  importSave(save, slotId, filename = '', {independent=false} = {}) {
    validateSave(save);
    const number = independent ? null : phoneSlotNumber({ save });
    // A local Tavern slot has no numbered game counterpart. Import its save
    // under a fresh UUID, without claiming or replacing a numbered phone slot.
    const localCard = !number && save.data.prompts?.[tavernCardKey]?.data;
    return this.transaction(() => {
      const matches = number ? this.list('slot').filter(s => phoneSlotNumber(s) === number) : [];
      if (matches.length > 1) throw new Error('存在重复手机槽位，请重启桌面 Agent 完成旧数据修复后再导入');
      const prior = slotId ? this.get('slot', slotId) : matches[0];
      if (slotId && !prior) throw new Error('槽位不存在');
      if (prior && phoneSlotNumber(prior) !== number) throw new Error('导入文件的槽位号与目标不一致，请按文件原槽位导入');
      if (matches.length && prior?.id !== matches[0].id) throw new Error('该手机槽位已有对应空间，不能创建重复绑定');
      if (prior && this.list('session').some(s => s.slotId === prior.id && (s.status === 'running' || this.hasActiveChatStage(s.id)))) throw new Error('该槽位仍有生成中的会话，请停止或等待完成后导入');
      if (prior) this.backup(prior, 'before-import');
      const name = prior?.name || (number ? `手机槽位 ${number}` : String(localCard?.name || save.name || filename || '导入的聊天').slice(0,100));
      return this.put('slot', { ...(prior || {}), id: prior?.id || id(), phoneSlot: number, name, revision: id(), updatedAt: Date.now(), importedAt: Date.now(), persona: '', personaKey: null, save: structuredClone(save) });
    });
  }
  repairSlotDuplicates() {
    const groups = new Map();
    for (const slot of this.list('slot')) {
      const number = phoneSlotNumber(slot); if (!number) continue;
      if (!groups.has(number)) groups.set(number, []);
      groups.get(number).push(slot);
    }
    const duplicates = [...groups].filter(([, slots]) => slots.length > 1);
    if (!duplicates.length) return { merged: 0, detached: 0 };
    const involved = new Set(duplicates.flatMap(([, slots]) => slots.map(s => s.id)));
    if (this.list('session').some(s => involved.has(s.slotId) && (s.status === 'running' || this.hasActiveChatStage(s.id)))) throw new Error('重复槽位仍有运行中的会话，暂不修复');
    const databaseBackup = join(this.root, 'backups', `before-slot-dedup-${Date.now()}-${id()}.sqlite`);
    this.db.prepare('VACUUM INTO ?').run(databaseBackup);
    return this.transaction(() => {
      let merged = 0, detached = 0; const repaired = [];
      for (const [number, slots] of duplicates) {
        const occupied = slots.filter(s => hasSaveFile(s.save)), canonical = occupied[0] || slots[0];
        for (const slot of slots) this.backup(slot, 'before-slot-dedup');
        // Empty local workspaces are independent conversations, not another
        // copy of the phone's save. Preserve them but remove the false binding.
        for (const slot of slots.filter(s => s.id !== canonical.id && !hasSaveFile(s.save))) {
          const save = structuredClone(slot.save); save.slotId = null;
          this.put('slot', { ...slot, phoneSlot: null, save, revision: id(), updatedAt: Date.now() }); detached++;
        }
        if (occupied.length < 2) continue;
        const newest = occupied.reduce((a, b) => Number(a.importedAt || a.updatedAt || 0) > Number(b.importedAt || b.updatedAt || 0) ? a : b);
        const save = structuredClone(newest.save), engine = globalThis.MeijuSyncEngine;
        save.data.diary = occupied.reduce((diaries, s) => engine.mergeDiaries(diaries, s.save.data.diary), []);
        save.data.localMemory = occupied.reduce((memory, s) => engine.mergeMemories(memory, s.save.data.localMemory), null);
        const others = occupied.filter(s => s.id !== canonical.id), oldIds = new Set(others.map(s => s.id));
        this.put('slot', { ...canonical, phoneSlot: number, save, persona: newest.persona || '', personaKey: newest.personaKey || null, revision: id(), updatedAt: Date.now(), importedAt: newest.importedAt || newest.updatedAt });
        for (const slot of others) {
          this.put('slot_archive', { id: slot.id, slot, canonicalId: canonical.id, archivedAt: Date.now(), reason: 'duplicate-phone-slot' });
          this.put('slot_alias', { id: slot.id, targetId: canonical.id });
          this.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run('slot', slot.id); merged++;
        }
        // Only the association moves: model prefixes, messages, usage, artifact
        // IDs and existing persona snapshots remain unchanged.
        for (const { kind, json } of this.db.prepare('SELECT kind,json FROM docs').all()) {
          const row = JSON.parse(json);
          if (kind === 'tavern_seed' && oldIds.has(row.slotId)) {
            // The slot ID is also part of the lookup key. Keep the imported
            // branch boundary when duplicate phone slots are consolidated.
            const key = canonical.id + row.id.slice(row.slotId.length);
            if (row.slotId === newest.id || !this.get(kind,key)) this.put(kind,{ ...row, id:key, slotId:canonical.id });
            this.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run(kind,row.id);
            continue;
          }
          if (oldIds.has(row.slotId)) this.put(kind, { ...row, slotId: canonical.id });
          if (kind === 'memory_tombstone') for (const old of oldIds) if (row.id.startsWith(`${old}:`)) {
            const target = `${canonical.id}:${row.id.slice(old.length + 1)}`, existing = this.get(kind, target);
            if (!existing || Number(row.timestamp || 0) > Number(existing.timestamp || 0)) this.put(kind, { ...row, id: target });
            this.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run(kind, row.id);
          }
        }
        repaired.push({ number, id: canonical.id, adoptedFrom: newest.id, archived: others.map(s => s.id) });
      }
      const report = { id: 'slot-dedup-v1', merged, detached, repaired, databaseBackup, timestamp: Date.now() };
      this.put('preference', report); return report;
    });
  }
  fillMissingPhoneSlot(number, save) {
    if (!Number.isInteger(number) || number < 1 || number > 10 || save?.slotId !== number) throw new Error('同步槽位号不匹配');
    validateSave(save); if (!hasSaveFile(save)) throw new Error('来源槽位没有存档文件');
    return this.transaction(() => {
      const { old, empty, local } = this.phoneSyncTarget(number);
      if (old) return { filled: false, occupied: true, slotId: old.id };
      if (local) this.detachDesktopPlaceholder(local, save);
      if (empty) this.backup(empty, 'before-first-pair-fill');
      const slot = this.put('slot', { ...(empty || {}), id: empty?.id || id(), phoneSlot: number, name: empty?.name || `手机槽位 ${number}`, persona: empty?.persona || '', personaKey: empty?.personaKey || null, save: structuredClone(save), revision: id(), updatedAt: Date.now() });
      return { filled: true, slotId: slot.id, revision: slot.revision };
    });
  }
  updatePersona(slotId, persona, name, personaKey = undefined) {
    const slot = this.get('slot', slotId); if (!slot) throw new Error('槽位不存在');
    if (this.chatBranches.slotActive(slot.id)) throw new Error('该槽位仍有生成中的会话，请等待完成后修改人设');
    if (typeof persona !== 'string') throw new Error('人设应为文本');
    const key = personaKey === undefined ? slot.personaKey ?? null : personaKey || null;
    validatePersonaKey(slot, key);
    this.backup(slot, 'before-persona');
    return this.put('slot', { ...slot, persona, personaKey: key, name: name || slot.name, revision: id(), updatedAt: Date.now() });
  }
  addDiary(...args) { return this.saveSessionDiary(...args).diary; }
  saveSessionDiary(slotId, content, sessionId, timestamp = Date.now()) {
    if (typeof content !== 'string' || !content.trim()) throw new Error('日记为空，未写入');
    return this.transaction(() => {
      const previous = this.list('diary').find(d => d.sessionId === sessionId);
      if (previous) return { diary: previous, created: false };
      if (!validDiaryTimestamp(timestamp)) throw new Error('日记书写时间无效，未写入');
      const slot = this.get('slot', slotId); if (!slot) throw new Error('槽位不存在');
      if (this.chatBranches.slotActive(slot.id)) throw new Error('该槽位仍有生成中的会话，请等待完成后同步');
      this.backup(slot, 'before-diary');
      const diary = { id: id(), slotId, sessionId, content, timestamp };
      const next = structuredClone(slot);
      next.save.data.diary ??= [];
      next.save.data.diary.push({ diaryId: diary.id, timestamp: diary.timestamp, date: new Date(diary.timestamp).toLocaleDateString('zh-CN'), content, mode: 'desktop-agent' });
      next.revision = id(); next.updatedAt = Date.now();
      this.put('slot', next); this.put('diary', diary);
      return { diary, created: true };
    });
  }
  syncSnapshot(slotId) {
    const s = this.get('slot', slotId); if (!s) throw new Error('槽位不存在');
    return { slotId: s.id, revision: s.revision, name: s.name, save: s.save, persona: s.persona, personaKey: s.personaKey ?? null };
  }
  pushSnapshot(slotId, baseRevision, payload, deviceId) {
    validateSave(payload.save);
    if (payload.persona !== undefined && typeof payload.persona !== 'string') throw new Error('同步人设应为文本');
    if (payload.personaKey !== undefined) validatePersonaKey({ save: payload.save }, payload.personaKey);
    return this.transaction(() => {
      const slot = this.get('slot', slotId); if (!slot) throw new Error('槽位不存在');
      if (this.chatBranches.slotActive(slot.id)) throw new Error('该槽位仍有生成中的会话，请等待完成后同步');
      if (slot.revision !== baseRevision) {
        const conflict = this.put('conflict', { id: id(), slotId, deviceId, baseRevision, currentRevision: slot.revision, payload, timestamp: Date.now() });
        return { conflict: conflict.id, revision: slot.revision };
      }
      this.backup(slot, 'before-sync');
      const next = this.put('slot', { ...slot, save: payload.save, persona: payload.persona ?? slot.persona, personaKey: payload.personaKey === undefined ? slot.personaKey ?? null : payload.personaKey || null, revision: id(), updatedAt: Date.now() });
      return { revision: next.revision };
    });
  }
}
