// Phone and PC publish the selected conversation, never the provider request,
// system snapshot, alternate versions or tool trace. Received rows are inert
// and only become chat messages after an explicit local resume.
import { hash, phoneSlotNumber } from './store.mjs';
import { contentText, validateImage } from './images.mjs';
import { createSession } from './prompts.mjs';
import { rememberTavernEnd } from './tavern-store.mjs';
import { tavernCardKey } from './persona.mjs';
import { DIARY_REQUEST } from './agent.mjs';
import { isTurn } from './context.mjs';
import '../public/conversation-starter.js';

const CACHE = 'chat_history_cache', INDEX = 'chat_history_index', MESSAGES = 'chat_history_messages';
const validId = id => typeof id === 'string' && /^(?:mobile_[a-z0-9_-]{1,128}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(id);
const validTime = time => Number.isSafeInteger(time) && time > 0 && time <= 8640000000000000;
const atomic = (store, fn) => store.db.isTransaction ? fn() : store.transaction(fn);
const metadata = ({ messages, ...entry }) => entry;
const fingerprint = (messages, tavernEnd) => hash({ messages, tavernEnd });
const visible = text => text.replace(/<(think|thinking|analysis|reasoning|记忆|ta_plan|tw_plan|tool_call|tool_result|function_call)(?:\s[^>]*)?>[\s\S]*?(?:<\/\1\s*>|$)/gi,'').trim();
const preview = text => visible(text).replace(/<\/?(?:ta|tw)_\w+\s*>/gi, ' ').replace(/\s+/g,' ').trim().slice(0,110);
const snippet = row => preview(row.text) || (row.image ? '图片' : '');

function requireSlot(store, slotId) {
  const slot = typeof slotId === 'string' && store.get('slot',slotId);
  if (!slot) throw new Error('存档空间不存在');
  return slot;
}
function checkImage(image) {
  if (typeof image !== 'string') throw new Error('聊天图片格式无效');
  if (/^data:image\/gif;base64,[A-Za-z0-9+/]+={0,2}$/i.test(image)) {
    const bytes = Buffer.from(image.slice(image.indexOf(',')+1),'base64');
    if (!/^GIF8[79]a$/.test(bytes.toString('ascii',0,6)) || bytes.length > 4*1024*1024)
      throw new Error('聊天图片格式或大小无效');
    return image;
  }
  return validateImage(image.replace(/^data:image\/jpg;/i,'data:image/jpeg;'));
}
function cleanMessage(item) {
  if (!item || !['assistant','user'].includes(item.role) || typeof item.text !== 'string')
    throw new Error('聊天消息无效');
  const text = item.role === 'assistant' ? visible(item.text) : item.text;
  const image = item.image != null && item.image !== '' ? checkImage(item.image) : null;
  if (!text.trim() && !image) return null;
  const row = { role:item.role, text };
  if (image) row.image = image;
  if (item.tavernFloor != null) {
    if (!Number.isSafeInteger(item.tavernFloor) || item.tavernFloor < 0) throw new Error('聊天楼层无效');
    row.tavernFloor = item.tavernFloor;
    if (item.tavernReprise === true) row.tavernReprise = true;
  }
  return row;
}

function makeRecord(input, messages) {
  const first = messages.find(m => m.role === 'user') || messages[0], last = messages.at(-1);
  const row = {
    id:input.id, open:!!input.open, time:input.time, count:messages.length,
    character:preview(input.character || '') || '对话',
    title:preview(input.title || '') || snippet(first) || '对话',
    excerpt:preview(input.excerpt || '') || (last !== first ? snippet(last) : ''),
    diarySaved:!!input.diarySaved, messages
  };
  if (row.diarySaved) row.diaryId = input.diaryId || input.id;
  if (input.originId) row.originId = input.originId;
  if (input.tavernEnd != null) row.tavernEnd = input.tavernEnd;
  row.revision = input.revision || 'p' + hash([row.open,row.diaryId,messages,row.tavernEnd]);
  return row;
}

function incoming(slot, input) {
  if (!validId(input?.id) || !validTime(input.time) ||
      (input.slotId != null && input.slotId !== slot.id) ||
      (input.slot != null && input.slot !== phoneSlotNumber(slot)) ||
      (input.open != null && typeof input.open !== 'boolean') ||
      typeof input.diarySaved !== 'boolean' || (input.open && input.diarySaved) ||
      (input.diaryId && !validId(input.diaryId)) ||
      (input.originId && (!validId(input.originId) || input.originId === input.id)) ||
      (input.revision != null && (typeof input.revision !== 'string' || !/^[a-z0-9_.:-]{1,160}$/i.test(input.revision))) ||
      (input.tavernEnd != null && (!Number.isSafeInteger(input.tavernEnd) || input.tavernEnd < -1)) ||
      ['title','excerpt','character'].some(key => input[key] != null && typeof input[key] !== 'string') ||
      !Array.isArray(input.messages) || (input.count != null && input.count !== input.messages.length))
    throw new Error('聊天记录格式或槽位无效');
  const rows = input.messages.map(cleanMessage).filter(Boolean);
  if (!rows.length) throw new Error('聊天记录没有可显示的消息');
  return makeRecord(input, rows);
}

function nativeMessages(store, session) {
  const workStarts = new Set(store.db.prepare(
    "SELECT DISTINCT json_extract(json,'$.startMessageId') AS id FROM docs WHERE kind='work_event' AND json_extract(json,'$.sessionId')=?"
  ).all(session.id).map(row => row.id));
  let work = false;
  const messages = [];
  for (const {id,message:m} of store.chatBranches.records(session.id)) {
    if (isTurn(m)) work = workStarts.has(id);
    if (work || m.workId || m.tool_calls?.length || m.function_call || !['user','assistant'].includes(m.role)) continue;
    const text = contentText(m.content);
    if (m.role === 'user') {
      if (text === DIARY_REQUEST) break;
      if (!isTurn(m) || text === globalThis.MeijuConversationStarter.request) continue;
    }
    // A mobile bubble carries a single image. Preserve additional attachments
    // as image-only bubbles without repeating the user's caption.
    const images = Array.isArray(m.content) ? m.content.filter(p => p?.type === 'image_url').map(p => p.image_url?.url) : [];
    for (let i=0; i<Math.max(1,images.length); i++) {
      const item = cleanMessage({role:m.role, text:i ? '' : text, image:images[i],
        tavernFloor:m.tavernFloor, tavernReprise:m.tavernReprise});
      if (item) messages.push(item);
    }
  }
  return messages;
}
function available(store, session) {
  return session && !session.temporary && session.mode !== 'temporary' && session.status !== 'running' &&
    !session.pendingDiary && !session.pendingWork && !session.pendingQuestion && !store.hasActiveChatStage(session.id);
}
function nativeHistory(store, slot, session, detail) {
  if (!available(store, session) || session.slotId !== slot.id) return null;
  const stamp = store.chatRevision(session.id) + (session.closed ? '-end' : '-open');
  const cached = store.get(CACHE,session.id);
  if (cached?.stamp === stamp && (!detail || !cached.entry)) return cached.entry;
  if (!detail) session = store.get('session',session.id);
  const messages = nativeMessages(store,session);
  if (!messages.length || (!session.closed && !cached?.entry &&
      session.originDigest === fingerprint(messages,session.tavernEnd))) {
    store.put(CACHE,{id:session.id,slotId:slot.id,stamp,entry:null});
    return null;
  }
  if (cached?.stamp === stamp) return {...cached.entry,messages};
  const diary = session.closed && store.db.prepare(
    "SELECT id,json_extract(json,'$.timestamp') AS time FROM docs WHERE kind='diary' AND json_extract(json,'$.sessionId')=? AND json_extract(json,'$.slotId')=?"
  ).get(session.id,slot.id);
  const profile = session.system?.find(row => row.content?.startsWith?.('本会话人设（固定快照）：\n'))?.content;
  const character = profile?.match(/\nname:\s*([^\n]+)/)?.[1]?.trim() || slot.name;
  const time = diary?.time || (cached ? Math.max((cached.entry?.time || 0)+1, Date.now()) : session.createdAt || Date.now());
  const result = makeRecord({id:session.id, character, time, open:!session.closed, diarySaved:!!session.closed,
    diaryId:diary?.id, originId:session.originId, tavernEnd:session.tavernEnd}, messages);
  const entry = metadata(result);
  // Native bodies already exist in the selected branch. Persist only the
  // projection's index so listing an old library never re-decodes its images.
  store.put(CACHE,{id:session.id,slotId:slot.id,stamp,entry});
  return detail ? result : entry;
}

const imported = (store, slot) => store.db.prepare(
  "SELECT json FROM docs WHERE kind=? AND json_extract(json,'$.slotId')=?"
).all(INDEX,slot.id).map(r => JSON.parse(r.json));
// Keep large prompt snapshots, provider profiles and open task state out of
// the hot path. Only an uncached native session needs its full record.
const sessions = (store,slot) => store.db.prepare(`
  SELECT id,json_extract(json,'$.slotId') AS slotId,json_extract(json,'$.closed') AS closed,
         json_extract(json,'$.mode') AS mode,json_extract(json,'$.status') AS status,
         json_extract(json,'$.temporary') AS temporary,json_extract(json,'$.pendingDiary') AS pendingDiary,
         json_type(json,'$.pendingWork') IN ('object','true') AS pendingWork,
         json_type(json,'$.pendingQuestion') IN ('object','true') AS pendingQuestion,
         json_extract(json,'$.originId') AS originId,json_extract(json,'$.originRevision') AS originRevision,
         json_extract(json,'$.originDigest') AS originDigest,json_extract(json,'$.tavernEnd') AS tavernEnd
  FROM docs WHERE kind='session' AND json_extract(json,'$.slotId')=?`).all(slot.id);

// Only the display fields travel with desktop state. Bodies stay on demand.
export function phoneHistorySummaries(store) {
  return store.list(INDEX).map(({slotId,entry:{id,title,time,count,open,diarySaved}}) =>
    ({slotId,id,title,time,count,open,diarySaved}));
}

export function historyIndex(store, slotId) {
  const slot = requireSlot(store,slotId);
  const items = new Map(), diaries = new Set();
  function add(row) {
    if (!row || items.has(row.id) || (row.diaryId && diaries.has(row.diaryId))) return;
    if (row.diaryId) diaries.add(row.diaryId);
    items.set(row.id,row);
  }
  for (const s of sessions(store,slot)) add(nativeHistory(store,slot,s,false));
  for (const row of imported(store,slot)) add(row.entry);
  return [...items.values()].sort((a,b)=>b.time-a.time || a.id.localeCompare(b.id));
}

export function getHistory(store, slotId, id) {
  const slot = requireSlot(store,slotId);
  if (!validId(id)) return null;
  const session = store.get('session',id);
  if (session) return nativeHistory(store,slot,session,true);
  const row = store.get(INDEX,slot.id+':'+id) || imported(store,slot).find(item=>item.entry.id===id);
  if (!row || row.slotId !== slot.id) return null;
  const body = store.get(MESSAGES,row.id);
  return body?.slotId === slot.id ? {...row.entry,messages:body.messages} : null;
}

export function mergeHistory(store, slotId, records) {
  const slot = requireSlot(store,slotId);
  if (!Array.isArray(records)) throw new Error('请提供聊天记录列表');
  const count = atomic(store,() => {
    const previous = new Map(imported(store,slot).map(row=>[row.entry.id,row]));
    const diaries = new Set([...previous.values()].map(row=>row.entry.diaryId).filter(Boolean));
    let changed = 0;
    for (const input of records) {
      const record = incoming(slot,input);
      if (store.get('session',record.id)) continue; // Never replace the native branch.
      if (record.diaryId && (diaries.has(record.diaryId) || store.get('diary',record.diaryId)?.slotId === slot.id)) continue;
      const known = previous.get(record.id), prior = known?.entry;
      if (prior && (!prior.open || (record.open && (record.revision === prior.revision || record.time < prior.time)))) continue;
      const key = known?.id || slot.id + ':' + record.id;
      const row = {id:key,slotId:slot.id,entry:metadata(record)};
      store.put(INDEX,row);
      store.put(MESSAGES,{id:key,slotId:slot.id,messages:record.messages});
      previous.set(record.id,row);
      if (record.diaryId) diaries.add(record.diaryId);
      changed++;
    }
    return changed;
  });
  if (count) store.notify({kind:INDEX,id:slot.id});
  return count;
}

export function resumeHistory(store,slotId,id,config,tools,expectedRevision) {
  const slot = requireSlot(store,slotId);
  return atomic(store,() => {
    const source = getHistory(store,slot.id,id);
    if (!source?.open) throw new Error('这条记录已结束或暂时无法继续，请刷新记录');
    if (expectedRevision != null && expectedRevision !== source.revision) throw new Error('聊天记录已更新，请刷新后再继续');
    if (store.get('session',id)) return {id};
    for (const prior of sessions(store,slot)) {
      if (!prior.closed && prior.originId === id && prior.originRevision === source.revision &&
          available(store,prior) && prior.originDigest === fingerprint(nativeMessages(store,prior),prior.tavernEnd ?? undefined))
        return {id:prior.id};
    }
    // createSession snapshots THIS computer's persona, configuration and tools.
    // Discard only the newly created seed rows: the incoming selected path
    // already includes its own greeting / imported tail.
    const session = createSession(store,slot.id,config,tools);
    store.db.prepare('DELETE FROM messages WHERE session=?').run(session.id);
    if (session.tavernIdentity && Number.isInteger(session.tavernEnd) && Number.isInteger(source.tavernEnd)) {
      const archive = slot.save.data.prompts?.[tavernCardKey]?.meiju?.archive;
      const max = archive?.lastFloor ?? archive?.rows?.at(-1)?.floor ?? session.tavernEnd;
      session.tavernEnd = Math.min(source.tavernEnd,max);
      rememberTavernEnd(store,session);
    }
    for (const row of source.messages) {
      const content = row.image ? [{type:'text', text:row.text},{type:'image_url',image_url:{url:row.image,detail:'auto'}}] : row.text;
      const message = {role:row.role, content};
      if (session.tavernIdentity && Number.isInteger(row.tavernFloor)) {
        message.tavernFloor = row.tavernFloor;
        if (row.tavernReprise) message.tavernReprise = true;
      }
      store.append(session.id,message);
    }
    session.title = source.title.slice(0,48);
    session.originId = source.id;
    session.originRevision = source.revision;
    session.originDigest = fingerprint(nativeMessages(store,session),session.tavernEnd);
    store.put('session',session);
    return {id:session.id};
  });
}
