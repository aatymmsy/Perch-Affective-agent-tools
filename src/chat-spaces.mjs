// An independent chat space is addressed by its desktop UUID. Its phone
// storage number is private to that installation and never claims a game save.
import { id, hasSaveFile, phoneSlotNumber, validateSave } from './store.mjs';
import { resolvePersona, tavernCardKey, tavernUser } from './persona.mjs';
import { Card } from './tavern-codecs.mjs';
import { parseTavernRecord, bookSignature, mergeBookPrefs } from './tavern-store.mjs';
import { importMemory, portableMemory } from './auto-sync.mjs';
const engine = globalThis.MeijuSyncEngine;

export function isSpace(store,slot) {
  if (!slot) return false;
  if (phoneSlotNumber(slot) == null || store.isDesktopPlaceholder(slot)) return true;
  if (!hasSaveFile(slot.save)) return false;
  return !isPhoneGame(slot.save?.data?.gameData);
}

export function isPhoneGame(g) {
  return g?.version === '1.0.0' && Number.isFinite(g.characterStats?.affection) &&
    Number.isFinite(g.playerProgress?.coins) && !!g.characterSystemData && !!g.timeSystem &&
    !!g.inventory && !!g.shopSystem && !g.characterSystemData.currentPersonaPackId;
}

export function profileForPhone(slot, independent = false) {
  const selected = resolvePersona(slot);
  const override = slot.persona?.trim();
  const source = slot.save.data.prompts?.[selected.key];
  if (!independent && !override && !slot.personaKey) return null;
  if (override) {
    // An editable overlay must still be able to reveal the underlying card.
    const base = profileForPhone({...slot,persona:''}, independent);
    return {...base, name:slot.name, override};
  }
  if (source && !selected.error) return { name: slot.name, card: {data:Card.parse(source).data} };
  return {name:slot.name, card:{data:{name:slot.name, description:selected.error ? '请按当前会话的设定自然回应。' : selected.text}}};
}

function stale() { throw Object.assign(new Error('聊天空间已变化，请重新同步'), {status:409}); }
// Run after history exchange because saving a profile changes the slot revision.
// Both clients may have edited text since their last shared baseline.
export function updatePhoneOverride(store, serverId, body) {
  if (body?.serverId !== serverId || typeof body.slotId !== 'string' || typeof body.override !== 'string' ||
      typeof body.base !== 'string' || !body.baseRevision || /\0/.test(body.override))
    throw new Error('角色人设同步参数无效');
  return store.transaction(() => {
    const slot = store.get('slot',body.slotId);
    const independent = body.number === null;
    if (!slot || slot.id !== body.slotId || slot.revision !== body.baseRevision ||
        (independent ? !isSpace(store,slot) : !Number.isInteger(body.number) ||
          phoneSlotNumber(slot) !== body.number || isSpace(store,slot))) stale();
    const current = slot.persona?.trim() || '', text = body.override.trim();
    if (current !== body.base.trim() && current !== text)
      throw Object.assign(new Error('电脑和手机都修改了角色人设，请在手机「人设与用户」中选择保留的版本'), {status:409});
    const saved = current === text ? slot : store.updatePersona(slot.id,text);
    return {serverId,slotId:saved.id,revision:saved.revision,override:text,profile:profileForPhone(saved,independent)};
  });
}

export function exchangeSpace(store, body) {
  return store.transaction(()=>{
    const slot = store.get('slot',body?.slotId);
    if (!isSpace(store,slot) || slot.id !== body.slotId || slot.revision !== body.baseRevision) stale();
    if (store.chatBranches.slotActive(slot.id) || store.db.prepare(
      "SELECT 1 FROM docs WHERE kind='session' AND json_extract(json,'$.slotId')=? AND json_extract(json,'$.status')='running' LIMIT 1"
    ).get(slot.id)) throw Error('聊天仍在生成，请完成后再同步');
    const data = slot.save.data;
    const incoming = body.diary ?? [];
    validateSave({data:{gameData:{},diary:incoming}});
    const diary = engine.mergeDiaries(data.diary || [],incoming);
    const localMemory = engine.mergeMemories(engine.mergeMemories(data.localMemory, portableMemory(store,slot.id)),body.localMemory);
    const stored = data.prompts?.[tavernCardKey];
    const updated = body.bookPrefs && stored && body.bookSignature === bookSignature(stored)
      ? {...stored, meiju:{...stored.meiju,bookPrefs:{...stored.meiju?.bookPrefs}}} : null;
    const booksChanged = updated && mergeBookPrefs(updated, body.bookPrefs);
    const changedPC = !!booksChanged || engine.stable(diary)!==engine.stable(data.diary || []) ||
      engine.stable(localMemory)!==engine.stable(engine.mergeMemories(data.localMemory));
    if (changedPC) {
      store.backup(slot,'before-chat-space-sync');
      if (booksChanged) data.prompts[tavernCardKey]=updated;
      Object.assign(data,{diary,localMemory});
      Object.assign(slot,{revision:id(),updatedAt:Date.now()});
      store.put('slot',slot);
    }
    importMemory(store,slot.id,localMemory);
    const original = data.prompts?.[tavernCardKey];
    const profile = profileForPhone(slot,true);
    const card = original || profile.card || {data:{name:slot.name,description:profile.override}};
    return {slotId:slot.id,revision:slot.revision,name:slot.name,diary,localMemory,changedPC,
      user:tavernUser(slot),card,override:profile.override || '',independent:true};
  });
}

// A phone can also create a chat after its ten original slots are full.
// The local identity makes retries idempotent, even if a response was lost.
export function registerSpace(store,device,body) {
  if (!/^[\w-]{12,100}$/.test(body?.key || '')) throw Error('手机聊天编号无效');
  const key = device.id+':'+body.key;
  return store.transaction(()=>{
    const prior=store.get('phone_space',key);
    if (prior) {
      const slot=store.get('slot',prior.slotId);
      if (!isSpace(store,slot)) stale();
      return {id:slot.id,revision:slot.revision,name:slot.name};
    }
    const name=String(body.name || '手机聊天').trim().slice(0,100);
    const prompts={};
    if (body.card) {
      const {data,archive}=parseTavernRecord(body.card);
      prompts[tavernCardKey]={data,meiju:{...body.card.meiju,archive,presetId:''}};
    }
    const slot=store.createSlot(name,{localOnly:true,prompts});
    store.put('phone_space',{id:key,slotId:slot.id});
    return {id:slot.id,revision:slot.revision,name};
  });
}
