import { readJSON, json } from './sync.mjs';
import { createTavernSlot, getTavern, listTavernPresets, saveTavernPreset,
  selectTavernPreset, deleteTavernPreset, desktopPreset, localBookList, updateLocalBook } from './tavern-store.mjs';

// ZIP is unpacked and checked in the renderer. Allow for UTF-8 and JSON escaping
// of a large transcript here, without raising the limit for ordinary requests.
export const importLimit = 128 * 1024 * 1024;
const presetLimit = 20 * 1024 * 1024;
function counts(archive) {
  return { hasArchive: !!archive?.rows?.length, rowCount: archive?.rows?.length || 0,
    summaryCount: archive?.summaries?.length || 0 };
}
export function tavernSummary(store, slot, shared = null) {
  const prompts = slot.save?.data?.prompts;
  const card = prompts?.['meiju-tavern-card-v1'];
  const { preset, missingPreset } = shared ?? desktopPreset(store, slot);
  if (!card && !preset && !missingPreset) return {};
  return { tavernCard: Boolean(card?.data), ...counts(card?.meiju?.archive),
    presetName: preset?.name || '', missingPreset };
}

// Called only after the desktop server has checked Host, Origin and X-Agent-Token.
// No preset library or archive endpoint is published to the LAN listener.
export async function tavernRequest(req, res, url, store, config, tools) {
  const path = url.pathname.slice('/api/tavern'.length);
  if (req.method === 'GET' && path === '/presets')
    return json(res, 200, { entries:listTavernPresets(store) });
  if (req.method === 'POST' && path === '/import') {
    const {draft, preset} = await readJSON(req,importLimit);
    if (!draft?.data || typeof draft.data !== 'object' || Array.isArray(draft.data))
      throw new Error('请先选择有效的角色卡');
    const {slot, session} = createTavernSlot(store, {...draft,preset},config,tools);
    return json(res, 200, {slotId:slot.id, sessionId:session.id});
  }
  const deletion = path.match(/^\/presets\/([a-zA-Z0-9_.-]{1,128})\/delete$/);
  if (req.method === 'POST' && deletion) {
    const {confirmed} = await readJSON(req,4096);
    if (confirmed !== true) throw new Error('请确认删除预设');
    return json(res, 200, deleteTavernPreset(store,deletion[1]));
  }
  const local = path.match(/^\/slots\/([^/]+)\/books$/);
  if (local) {
    const slot = store.get('slot',local[1]);
    if (!slot) return json(res,404,{error:'存档不存在'});
    if (req.method==='GET') return json(res,200,localBookList(slot));
    if (req.method==='POST') return json(res,200,updateLocalBook(store,slot.id,await readJSON(req,4096)));
  }
  const target = path.match(/^\/slots\/([^/]+)(\/preset)?$/);
  if (target) {
    const slot = store.get('slot',target[1]);
    if (!slot) return json(res,404,{error:'存档空间不存在'});
    if (req.method === 'POST' && target[2]) {
      const {presetId,preset} = await readJSON(req,presetLimit);
      if (typeof presetId !== 'string' || (preset && !presetId)) throw new Error('请选择有效预设');
      store.transaction(() => {
        if (preset) saveTavernPreset(store,presetId,preset);
        selectTavernPreset(store,slot.id,presetId);
      });
      return json(res,200,{ok:true});
    }
    if (req.method === 'GET' && !target[2]) {
      const {data,user,preset,presetId,archive,identity,missingPreset} = getTavern(store,slot);
      const result = {slotName:slot.name,data,user,preset,presetId,missingPreset,...counts(archive)};
      if (url.searchParams.get('history') === '1') {
        const id = url.searchParams.get('sessionId');
        const session = id && store.get('session',id);
        if (id && session?.slotId !== slot.id) return json(res,404,{error:'会话不属于当前存档'});
        result.archive = archive;
        result.recall = session?.tavernIdentity === identity ? session?.tavernRecall ?? null : null;
      }
      return json(res,200,result);
    }
  }
  return json(res,404,{error:'酒馆操作不存在'});
}
