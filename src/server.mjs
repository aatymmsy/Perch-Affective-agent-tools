import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve, basename } from 'node:path';
import { readFileSync, existsSync, mkdirSync, createReadStream, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { importJSON } from './json-import.mjs';
import { Store, atomicJSON, phoneSlotNumber } from './store.mjs';
import { TOOLS } from './tools.mjs';
import { createSession } from './prompts.mjs';
import { readUserPersona, saveUserPersona, readRoleImage, saveRoleImage, slotRoleKey, hasSessionReferences } from './user-persona.mjs';
import { resolvePersona, personaChoices, validatePersonaKey } from './persona.mjs';
import { Agent, DIARY_REQUEST } from './agent.mjs';
import { validateOpening } from './chat-opening.mjs';
import { replyOutcome } from './reply-outcome.mjs';
import { Approvals } from './approvals.mjs';
import { completion, usageSummary, listModels } from './provider.mjs';
import { PROVIDERS, normalizeBaseURL, inferProvider } from './providers.mjs';
import { SyncService, readJSON, json } from './sync.mjs';
import { listWorldInfo, importWorldInfo, updateWorldInfo, deleteWorldInfo, maxWorldInfoFileBytes, withWorldInfo, worldInfoBooks } from './world-info-library.mjs';
import { LocalVoice } from './local-voice.mjs';
import { activeMemories, indexDiaries, forgetMemory, migrateMemories } from './memory.mjs';
import { chatScenePlaces, validateChatScene } from './chat-scene.mjs';
import { isTurn } from './context.mjs';
import { tavernAsset } from './tavern-codecs.mjs';
import { initializeDesktopPreset, desktopPreset } from './tavern-store.mjs';
import { tavernRequest, tavernSummary, importLimit } from './tavern-api.mjs';
import { prepareTavernTemporary } from './tavern-engine.mjs';
import { historyIndex, getHistory, resumeHistory, phoneHistorySummaries } from './chat-history.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scenePrefix = '/scenes/qiju/';
const sceneFiles = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['embed.js', 'text/javascript; charset=utf-8'],
  ['embed.css', 'text/css; charset=utf-8'],
  ['fallback.png', 'image/png'],
  ['THREE-LICENSE.txt', 'text/plain; charset=utf-8'],
  ...Object.keys(chatScenePlaces).flatMap(place =>
    ['day', 'night'].map(period => [`preview-${place}-${period}.webp`, 'image/webp'])),
]);
const scenePolicy = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
const validChatId = value => typeof value === 'string' && value.length > 0 && value.length <= 160;
const validChatRevision = value => typeof value === 'string' && /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value));

function visibleMessage({ reasoning_content, reasoning, adultStyleDirection, memoryPolicy, ...message }) { return message; }
const diaryInProgress = session => session.pendingDiary && !['error', 'interrupted'].includes(session.status);

function chatMessageView({ id, action, variants, ...row }) {
  const message = visibleMessage(row);
  if (!action) return message;
  const versions = variants?.versions || [];
  const index = versions.findIndex(entry => entry.id === variants.selectedId);
  return {
    ...message,
    messageId: id,
    editable: action === 'edit',
    regeneratable: action === 'regenerate',
    versions: {
      index: index < 0 ? 1 : index + 1,
      total: Math.max(1, versions.length),
      previous: versions[index - 1]?.id ?? null,
      next: index < 0 ? null : versions[index + 1]?.id ?? null,
    },
  };
}

function workView(messages, events) {
  const positions = new Map(messages.map((message, index) => [message.id, index]));
  const groups = new Map();
  for (const event of events) {
    if (!groups.has(event.workId)) groups.set(event.workId, []);
    groups.get(event.workId).push(event);
  }
  const visibleEvents = [], views = messages.map(chatMessageView);
  for (const [workId, progress] of groups) {
    const start = positions.get(progress.find(event => event.startMessageId)?.startMessageId);
    if (start === undefined) continue;
    const complete = progress.findLast(event => event.phase === 'complete');
    const endpoint = complete || progress.findLast(event => event.lastMessageId);
    const lastId = complete?.finalMessageId || endpoint?.lastMessageId;
    const end = lastId ? positions.get(lastId) : undefined;
    if ((complete || lastId) && (end === undefined || end < start)) continue;
    const nextTurn = messages.findIndex((message, index) => index > start && isTurn(message));
    const last = end ?? (nextTurn < 0 ? views.length : nextTurn) - 1;
    visibleEvents.push(...progress);
    for (let index = start; index <= last; index++) {
      views[index].workId = workId;
      views[index].workStage = index === start ? 'start' : complete && index === last ? 'final' : 'detail';
    }
  }
  return { messages: views, workEvents: visibleEvents };
}

export async function startApp({ root = process.env.PERCH_DATA || process.env.MEIJU_AGENT_DATA || join(project, 'data'), port = Number(process.env.PERCH_PORT || process.env.MEIJU_AGENT_PORT || 39781), syncPort = Number(process.env.PERCH_SYNC_PORT || process.env.MEIJU_AGENT_SYNC_PORT || 39782), callModel } = {}) {
  const sceneRoot = join(project, 'public', 'scenes', 'qiju');
  const sceneDirectory = [...sceneFiles.keys()].every(name => existsSync(join(sceneRoot, name))) ? sceneRoot : null;
  // Bind before opening storage: a duplicate start must never mark another process's runs interrupted.
  let dispatch = (req, res) => json(res, 503, { error: '服务正在初始化' });
  const server = http.createServer((req, res) => dispatch(req, res));
  server.requestTimeout = 0; server.headersTimeout = 15000;
  await new Promise((resolveStart, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolveStart); });
  let store;
  try {
  store = new Store(root);
  store.repairSlotDuplicates();
  initializeDesktopPreset(store);
  migrateMemories(store);
  const configPath = join(root, 'config.json');
  const defaults = { provider: 'openai', baseURL: 'https://api.openai.com/v1', model: '', apiKey: '', maxTokens: 8192, workMaxTokens: 32768, tokenParameter: 'max_tokens', temperature: null, workspace: join(root, 'files'), permissions: 'ask', maxContextChars: 400000, historyChars:12000, timeoutMs: 180000, extraBody: {} };
  let config = { ...defaults, ...(existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {}) };
  config.baseURL = normalizeBaseURL(config.baseURL);
  config.provider = inferProvider(config.baseURL);
  const envKeyBase = config.baseURL;
  const savedKey = base => normalizeBaseURL(base) === config.baseURL ? ((config.baseURL === envKeyBase && (process.env.PERCH_API_KEY || process.env.MEIJU_API_KEY)) || config.apiKey) : '';
  mkdirSync(config.workspace, { recursive: true });
  if (!store.list('slot').length) store.createSlot('我的存档');
  const publicConfig = () => { const { apiKey, ...rest } = config; return { ...rest, hasKey: Boolean(savedKey(config.baseURL)) }; };
  const approvals = new Approvals(store);
  const agent = new Agent(store, profile => {
    // Do not send an existing secret to a changed endpoint during a running session.
    if (normalizeBaseURL(profile.baseURL) !== config.baseURL) throw new Error('接口地址已改变，请新建会话后再使用密钥');
    return savedKey(profile.baseURL);
  }, callModel, { getPermissions: () => config.permissions, getWorkMaxTokens: () => config.workMaxTokens, approvals });
  const sessionStatus = session => agent.running.has(session.id) ? 'running' : session.status;
  const voice = new LocalVoice(root);
  const sync = new SyncService(store, { voice });
  let historyRevision = 0;
  store.subscribe(change => { if (change.kind === 'chat_history_index') historyRevision++; });
  const syncPreference = store.get('preference', 'lan-sync');
  if (syncPreference?.enabled) {
    try { await sync.start(syncPort); } catch (error) { console.error('恢复局域网同步失败：', error.message); }
  }
  const csrf = randomBytes(32).toString('hex');
  let closing = false;
  const temporaryRequests = new Set();
  const close = async () => {
    if (closing) return;
    closing = true;
    for (const controller of temporaryRequests) controller.abort();
    const summariesClosed = agent.close();
    const running = [...agent.running.values()]; for (const c of running) c.abort();
    await Promise.allSettled(running.map(c => c.finished));
    await summariesClosed;
    await sync.stop();
    voice.close();
    await new Promise(r => server.close(r)); store.close();
  };
  const onRequest = async (req, res) => {
    try {
      const host = req.headers.host;
      const allowedHosts = [`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`];
      if (!allowedHosts.includes(host)) return json(res, 403, { error: '仅允许本机访问桌面管理接口' });
      const origin = req.headers.origin;
      if (origin && !allowedHosts.some(h => origin === `http://${h}`)) return json(res, 403, { error: '拒绝跨站请求' });
      const url = new URL(req.url, `http://${host}`), path = url.pathname;
      if (path.startsWith('/api/')) {
        if (req.headers['x-agent-token'] !== csrf) return json(res, 403, { error: '页面会话已过期，请刷新' });
        if (req.method === 'POST' && path === '/api/shutdown') { json(res, 200, { ok: true }); setImmediate(() => close().catch(() => {})); return; }
        if (closing) return json(res, 503, { error: '服务正在停止' });
        if (req.method === 'GET' && path === '/api/state') {
          // A phone can start a sync while the desktop sync panel is closed.
          // Unchanged checks never read the database or rebuild the session list.
          const syncStamp = historyRevision + '-' + (sync.lastResult?.timestamp || 0);
          if (url.searchParams.get('afterSync') === syncStamp) return json(res,200,null);
          const shared = desktopPreset(store);
          const slots = store.list('slot').map(slot => {
            const { save, ...summary } = slot;
            const { text, ...personaInfo } = resolvePersona(slot);
            return { ...summary, phoneSlot: phoneSlotNumber(slot), personaInfo, diaryCount: save.data.diary?.length || 0,
              ...tavernSummary(store, slot, shared) };
          });
          const sessions = store.list('session').map(({ system, tools, profile, tavernRecall, openingPlan, ...s }) =>
            ({ ...s, status: sessionStatus(s), model: profile.model, permissions: profile.permissions }));
          return json(res, 200, { config: publicConfig(), scene: { available: Boolean(sceneDirectory) }, slots,
            slotAliases: store.list('slot_alias'), sessions, sync: sync.info(), syncStamp,
            phoneHistory: phoneHistorySummaries(store) });
        }
        if (path.startsWith('/api/tavern/')) return await tavernRequest(req,res,url,store,config,TOOLS);
        if (req.method === 'GET' && path === '/api/providers') return json(res, 200, PROVIDERS);
        if (req.method === 'POST' && path === '/api/models') {
          const b = await readJSON(req, 20000);
          const base = normalizeBaseURL(b.baseURL);
          if (b.apiKey !== undefined && typeof b.apiKey !== 'string') throw new Error('Key 应为文本');
          const key = b.apiKey === undefined ? savedKey(base) : b.apiKey.trim();
          const controller = new AbortController();
          const disconnected = () => { if (!res.writableEnded) controller.abort(); };
          res.on('close', disconnected);
          try { return json(res, 200, await listModels(base, key, { signal: controller.signal })); }
          finally { res.off('close', disconnected); }
        }
        if (req.method === 'POST' && path === '/api/config') {
          const body = await readJSON(req, 50000);
          const next = { ...config };
          for (const k of Object.keys(defaults)) if (body[k] !== undefined) next[k] = body[k];
          next.baseURL = normalizeBaseURL(next.baseURL);
          if (next.baseURL !== config.baseURL && body.apiKey === undefined) next.apiKey = '';
          if (body.provider === undefined) next.provider = inferProvider(next.baseURL);
          if (!PROVIDERS.some(p => p.id === next.provider)) throw new Error('厂商选项无效');
          if (typeof next.model !== 'string' || typeof next.workspace !== 'string' || typeof next.apiKey !== 'string') throw new Error('配置字段类型错误');
          if (!['ask', 'full', 'workspace'].includes(next.permissions)) throw new Error('权限模式无效');
          for (const [key, min, max] of [['maxTokens', 256, 131072], ['workMaxTokens', 256, 131072], ['maxContextChars', 10000, 4000000], ['historyChars',4000,100000], ['timeoutMs', 1000, 600000]]) if (!Number.isInteger(next[key]) || next[key] < min || next[key] > max) throw new Error(`${key} 超出有效范围`);
          if (!['max_tokens', 'max_completion_tokens'].includes(next.tokenParameter)) throw new Error('输出长度字段无效');
          if (next.temperature !== null && (!Number.isFinite(next.temperature) || next.temperature < 0 || next.temperature > 2)) throw new Error('temperature 应为空或 0–2');
          if (!next.extraBody || typeof next.extraBody !== 'object' || Array.isArray(next.extraBody)) throw new Error('扩展参数必须是 JSON 对象');
          for (const k of ['messages', 'tools', 'stream', 'model', 'max_tokens', 'max_completion_tokens']) if (k in next.extraBody) throw new Error(`扩展参数不允许覆盖 ${k}`);
          next.workspace = resolve(next.workspace); mkdirSync(next.workspace, { recursive: true });
          atomicJSON(configPath, next); config = next;
          return json(res, 200, publicConfig());
        }
        if (req.method === 'GET' && path === '/api/world-info') return json(res, 200, { books: listWorldInfo(store) });
        if (req.method === 'POST' && path === '/api/world-info/import') {
          const book = importWorldInfo(store, await readJSON(req, maxWorldInfoFileBytes * 2 + 4096));
          return json(res, 200, book);
        }
        const bookMatch = path.match(/^\/api\/world-info\/([a-f0-9-]{36})(\/delete)?$/);
        if (req.method === 'POST' && bookMatch) {
          const [, key, deletion] = bookMatch;
          const body = await readJSON(req, 4096);
          return json(res, 200, deletion ? deleteWorldInfo(store, key, body) : updateWorldInfo(store, key, body));
        }
        if (req.method === 'POST' && path === '/api/slots') { const body = await readJSON(req, 4096); return json(res, 200, store.createSlot(String(body.name || '新存档').slice(0, 100))); }
        if (req.method === 'POST' && path === '/api/import') {
          const body = await readJSON(req, importLimit);
          return json(res, 200, importJSON(store,body,publicConfig(),TOOLS));
        }
        const historyMatch = path.match(/^\/api\/slots\/([^/]+)\/chat-history(?:\/([\w.-]{1,160})(\/resume)?)?$/);
        if (historyMatch) {
          const [, slotId, id, resume] = historyMatch;
          if (!store.get('slot',slotId)) return json(res,404,{error:'槽位不存在'});
          if (req.method === 'GET' && !resume) {
            if (!id) return json(res,200,historyIndex(store,slotId));
            const record = getHistory(store,slotId,id);
            return record ? json(res,200,record) : json(res,404,{error:'聊天记录不存在'});
          }
          if (req.method === 'POST' && resume) {
            const body = await readJSON(req,4096);
            const result = resumeHistory(store,slotId,id,config,TOOLS,body.revision);
            return json(res,200,{id:result.id});
          }
          return json(res,405,{error:'聊天记录操作无效'});
        }
        const slotMatch = path.match(/^\/api\/slots\/([^/]+)(?:\/(export|persona|diaries|diary-summary|memories|delete))?$/);
        if (slotMatch) {
          const [, slotId, action] = slotMatch, slot = store.get('slot', slotId);
          if (!slot) return json(res, 404, { error: '槽位不存在' });
          if (req.method === 'POST' && action === 'delete') {
            const body = await readJSON(req, 4096);
            if (body.confirmed !== true) return json(res, 400, { error: '请先确认删除当前人设空间' });
            if (store.list('session').some(s => store.get('slot', s.slotId)?.id === slot.id && (s.status === 'running' || agent.running.has(s.id)))) return json(res, 409, { error: '该人设仍有生成中的会话，请停止或等待完成后删除' });
            return json(res, 200, store.deleteSlot(slot.id));
          }
          if (req.method === 'GET' && action === 'export') return json(res, 200, store.exportSave(slot.id));
          if (action === 'diary-summary') {
            const summaries = agent.diarySummaries;
            if (req.method === 'GET') return json(res, 200, summaries.status(slot.id));
            if (req.method === 'POST') {
              const body = await readJSON(req, 4096);
              if (!body?.next || typeof body.next !== 'string') throw Error('请先确认要补全的日记');
              if (!config.model.trim()) throw Error('请先在模型与权限中选择模型');
              const result = await summaries.manual(slot.id, body.next, publicConfig(), agent.callModel, agent.getKey);
              return json(res, 200, result);
            }
          }
          if (req.method === 'GET' && action === 'diaries') return json(res, 200, slot.save.data.diary || []);
          if (req.method === 'GET' && action === 'memories') { indexDiaries(store, slotId); return json(res, 200, activeMemories(store, slotId)); }
          if (req.method === 'GET' && action === 'persona') {
            const key = url.searchParams.has('key') ? url.searchParams.get('key') || null : slot.personaKey;
            validatePersonaKey(slot, key);
            const userPersona = url.searchParams.get('user') === '1' ? readUserPersona(store) : undefined;
            const current = resolvePersona(slot), card = resolvePersona({ ...slot, persona: '', personaKey: key });
            const role = url.searchParams.has('key') ? card : current;
            const roleImage = url.searchParams.has('key') || userPersona !== undefined
              ? readRoleImage(store, slotRoleKey(slot, role)) : undefined;
            return json(res, 200, { current, card, choices: personaChoices(slot), userPersona, roleImage });
          }
          if (req.method === 'POST' && action === 'persona') {
            // Two separate 10 MiB files plus base64 overhead. Validate each after decoding.
            const b = await readJSON(req, 64 * 1024 * 1024);
            if (b.persona === undefined && b.userPersona === undefined && b.roleImage === undefined) throw new Error('缺少人设');
            if (b.persona !== undefined && typeof b.persona !== 'string') throw new Error('角色人设应为文本');
            store.transaction(() => {
              const target = store.get('slot', slotId);
              if (!target) throw new Error('槽位不存在');
              if (b.userPersona !== undefined) saveUserPersona(store, b.userPersona);
              const updated = b.persona === undefined ? target :
                store.updatePersona(target.id, b.persona, String(b.name || target.name), b.personaKey);
              if (b.roleImage !== undefined) saveRoleImage(store, slotRoleKey(updated), b.roleImage);
            });
            return json(res, 200, { ok: true });
          }
        }
        if (req.method === 'POST' && path === '/api/temporary-chat') {
          const body = await readJSON(req);
          const rows = body.messages;
          if (!Array.isArray(rows) || rows.length < 1 || rows.length > 23 || rows.length % 2 !== 1 ||
              rows.some((row, i) => row?.role !== (i % 2 ? 'assistant' : 'user') ||
                typeof row.content !== 'string' || !row.content.trim() || (! (i % 2) && row.content.length > 6000)) ||
              rows.reduce((length, row) => length + row.content.length, 0) > 28000)
            return json(res, 400, { error: '临时对话内容无效或过长' });
          const slot = validChatId(body.slotId) && store.get('slot', body.slotId);
          if (!slot) return json(res, 404, { error: '请先选择一个槽位' });
          if (body.persona !== undefined &&
              (typeof body.persona !== 'string' || !body.persona.trim()))
            return json(res, 400, { error: '临时人设无效' });
          const { backup } = body;
          const { diaryLimit, diaryMessage } = globalThis.MeijuSavedPersona;
          if (backup !== undefined && (!backup || typeof backup.diary !== 'string' || backup.diary.length > diaryLimit ||
              !backup.profile || typeof backup.profile !== 'object' || Array.isArray(backup.profile)))
            return json(res, 400, { error: '临时槽位资料无效' });
          const persona = body.persona === undefined ? resolvePersona(slot) : { text: body.persona };
          if (persona.error) return json(res, 400, { error: persona.error });
          if (closing || res.destroyed) return;
          const controller = new AbortController();
          temporaryRequests.add(controller);
          const disconnected = () => controller.abort();
          res.once('close', disconnected);
          const { tools, tool_choice, functions, function_call, previous_response_id, ...extraBody } = config.extraBody || {};
          const profile = { ...config, extraBody };
          try {
            const instructions = backup
              ? '按当前人设自然聊天。可参考本次提供的备份日记和匹配的世界书条目。无需使用工具或生成日记。'
              : '按当前人设自然聊天。只参考这次提供的消息，不假定临时对话之外发生过任何互动。无需使用工具或生成日记。';
            const history = rows.map(({ role, content }) => ({ role, content }));
            let messages = [{ role: 'system', content: instructions + '\n\n' + persona.text }];
            if (backup?.diary) messages.push(diaryMessage(backup.diary));
            messages.push(...history);
            if (backup && !backup.tavernCard) {
              const matchingProfile = { ...backup.profile, creatorNotes: backup.profile.creator_notes, personaDescription: persona.text };
              const turnId = `${rows.length}:${history.at(-1).content}`;
              const session = { profile, system: [
                { role: 'system', content: '本会话人设（固定快照）：\n' + persona.text },
              ] };
              messages = withWorldInfo(messages, {}, worldInfoBooks(store), {
                session, history, turnId, persona: matchingProfile, personaIndex: 0,
                trigger: body.trigger === 'regenerate' ? 'regenerate' : 'normal',
              });
            }
            const temporary = prepareTavernTemporary(store,{slot,body,history,profile,messages});
            const result = await (callModel || completion)(temporary.profile, savedKey(profile.baseURL), temporary.messages, undefined, controller.signal);
            if (controller.signal.aborted || res.destroyed) return;
            const content = result?.message?.content;
            if (typeof content !== 'string' || !content.trim()) return json(res, 502, { error: '模型没有返回正文' });
            return json(res, 200, { text: content, outcome: replyOutcome(result) });
          } catch {
            if (!controller.signal.aborted && !res.destroyed)
              return json(res, 502, { error: '临时消息未取得模型回复，请检查模型设置后重试' });
          } finally {
            res.removeListener('close', disconnected);
            temporaryRequests.delete(controller);
            if (!res.writableEnded && !res.destroyed) res.end();
          }
          return;
        }
        if (req.method === 'POST' && path === '/api/sessions') {
          const b = await readJSON(req, 4096); return json(res, 200, createSession(store, b.slotId, config, TOOLS));
        }
        const memoryMatch = path.match(/^\/api\/memories\/([^/]+)\/delete$/);
        if (req.method === 'POST' && memoryMatch) { store.transaction(() => forgetMemory(store, memoryMatch[1])); return json(res, 200, { ok: true }); }
        const approvalMatch = path.match(/^\/api\/approvals\/([^/]+)\/decision$/);
        if (req.method === 'POST' && approvalMatch) { const b = await readJSON(req, 4096); return json(res, 200, approvals.decide(approvalMatch[1], b.decision)); }
        const questionMatch = path.match(/^\/api\/questions\/([^/]+)\/answer$/);
        if (req.method === 'POST' && questionMatch) {
          const body = await readJSON(req, 64 * 1024);
          if (!body || !validChatId(body.sessionId) || (body.answer !== null && typeof body.answer !== 'string')) {
            return json(res, 400, { error: '请填写回答，或选择跳过' });
          }
          return json(res, 200, agent.answerQuestion(body.sessionId, { questionId: questionMatch[1], answer: body.answer }));
        }
        const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)(?:\/(run|stop|delete|variants))?$/);
        if (sessionMatch) {
          const [, sessionId, action] = sessionMatch, session = store.get('session', sessionId);
          if (!session) return json(res, 404, { error: '会话不存在' });
          if (req.method === 'POST' && action === 'delete') { const b = await readJSON(req, 4096); return json(res, 200, await agent.remove(sessionId, b.mode === 'discard')); }
          if (req.method === 'GET' && !action) {
            const chat = store.chatView(sessionId);
            const work = workView(chat.messages, store.list('work_event').filter(event => event.sessionId === sessionId));
            return json(res, 200, { ...session, openingPlan:undefined, hasReferences:hasSessionReferences(store, session), status: sessionStatus(session), chatRevision: String(chat.revision), effectivePermissions: config.permissions, approvals: approvals.list(sessionId), ...work, pendingQuestion: session.pendingQuestion ?? null, usage: usageSummary(store.usages(sessionId)), artifacts: store.list('artifact').filter(a => a.sessionId === sessionId) });
          }
          if (req.method === 'POST' && action === 'stop') { agent.stop(sessionId); return json(res, 200, { ok: true }); }
          if (req.method === 'POST' && action === 'variants') {
            const b = await readJSON(req, 4096);
            if (!b || !validChatId(b.messageId) || !validChatId(b.targetId) || !validChatRevision(b.expectedRevision)) return json(res, 400, { error: '消息版本请求无效，请刷新会话' });
            const current = store.get('session', sessionId);
            if (!current || current.closed || sessionStatus(current) === 'running' || diaryInProgress(current)) return json(res, 409, { error: '当前会话无法切换版本' });
            const expectedRevision = Number(b.expectedRevision);
            if (store.chatRevision(sessionId) !== expectedRevision) return json(res, 409, { error: '当前消息版本已改变，请刷新会话' });
            const selected = store.selectChatVariant(sessionId, { messageId: b.messageId, versionId: b.targetId, expectedRevision });
            return json(res, 200, { ok: true, messageId: selected.messageId });
          }
          if (req.method === 'POST' && action === 'run') {
            const b = await readJSON(req, 24 * 1024 * 1024);
            if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: '请求内容无效' });
            try { validateOpening(b); }
            catch (e) { return json(res, 400, { error: e.message }); }
            if (b.resendReferences !== undefined && typeof b.resendReferences !== 'boolean')
              return json(res, 400, { error: '再次参考图片应为布尔值' });
            if (b.work !== undefined && typeof b.work !== 'boolean') return json(res, 400, { error: '工作模式应为布尔值' });
            const current = store.get('session', sessionId);
            if (!current) return json(res, 404, { error: '会话不存在' });
            if (sessionStatus(current) === 'running') return json(res, 409, { error: '会话正在运行' });
            if (current.closed) return json(res, 409, { error: '会话已结束，请新建会话' });
            if (b.expectedRevision !== undefined) {
              if (!validChatRevision(b.expectedRevision)) return json(res, 400, { error: '会话版本无效，请刷新会话' });
              if (store.chatRevision(sessionId) !== Number(b.expectedRevision)) return json(res, 409, { error: '当前消息版本已改变，已保留输入，请核对后重发' });
            }
            const scene = validateChatScene(b.scene);
            if (scene && !b.diary) {
              const slot = store.get('slot', current.slotId);
              if (!sceneDirectory || !slot || phoneSlotNumber(slot) !== 1) {
                return json(res, 400, { error: '家园场景仅对绑定手机编号 1 的槽位开放' });
              }
            }
            let variant;
            if (b.variant !== undefined) {
              const request = b.variant;
              if (!request || !['edit', 'regenerate'].includes(request.action) || !validChatId(request.messageId) || !validChatRevision(request.expectedRevision) ||
                  b.diary || b.retry || b.firstSpeak || b.images !== undefined || (request.action === 'edit' && typeof b.text !== 'string')) {
                return json(res, 400, { error: '消息编辑或重新输出请求无效' });
              }
              if (diaryInProgress(current)) return json(res, 409, { error: '日记正在生成，请稍后再试' });
              variant = { action: request.action, messageId: request.messageId, expectedRevision: Number(request.expectedRevision) };
              if (store.chatRevision(sessionId) !== variant.expectedRevision) return json(res, 409, { error: '当前消息版本已改变，请刷新会话' });
            }
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            // Browser navigation must not cancel a running command or lose a diary.
            let sentError = false;
            const emit = event => {
              if (event.type === 'error') sentError = true;
              if (!res.destroyed) {
                const view = event.type === 'message' ? { ...event, message: visibleMessage(event.message) } : event;
                res.write(JSON.stringify(view) + '\n');
              }
            };
            try { await agent.run(sessionId, b.diary ? DIARY_REQUEST : b.text, emit, { retry: Boolean(b.retry), diary: Boolean(b.diary), firstSpeak: b.firstSpeak === true, openingMode: b.openingMode, manualOpening: b.manualOpening, resendReferences: b.resendReferences === true, images:b.diary?[]:b.images, variant, scene, work: b.work }); }
            catch (error) { if (!sentError) emit({ type: 'error', error: error.message }); }
            res.end(); return;
          }
        }
        const artifactMatch = path.match(/^\/api\/artifacts\/([^/]+)$/);
        if (req.method === 'GET' && artifactMatch) {
          const artifact = store.get('artifact', artifactMatch[1]); if (!artifact) return json(res, 404, { error: '文件记录不存在' });
          const info = statSync(artifact.path); if (!info.isFile()) throw new Error('产出路径已不是文件');
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(artifact.path))}`, 'Content-Length': info.size });
          const stream = createReadStream(artifact.path); stream.on('error', () => res.destroy()); stream.pipe(res); return;
        }
        if (req.method === 'POST' && path === '/api/sync') {
          const b = await readJSON(req, 4096);
          if (b.action === 'sync' || b.action === 'start') { await sync.start(syncPort); store.put('preference', { id: 'lan-sync', enabled: true }); return json(res, 200, b.action === 'sync' ? sync.requestSync() : sync.info()); }
          if (b.action === 'stop') { await sync.stop(); store.put('preference', { id: 'lan-sync', enabled: false }); return json(res, 200, sync.info()); }
          if (b.action === 'pair') return json(res, 200, sync.renewPin());
          if (b.action === 'revoke') { sync.revoke(b.deviceId); return json(res, 200, sync.info()); }
        }
        const conflictMatch = path.match(/^\/api\/conflicts\/([^/]+)$/);
        if (req.method === 'GET' && conflictMatch) {
          const conflict = store.get('conflict', conflictMatch[1]); if (!conflict) return json(res, 404, { error: '冲突记录不存在' });
          return json(res, 200, conflict);
        }
        return json(res, 404, { error: '接口不存在' });
      }
      if (req.method === 'GET' && path.startsWith('/tavern/')) {
        const asset = tavernAsset(path);
        if (!asset) return json(res, 404, {error:'酒馆资源不存在'});
        res.writeHead(200, {'Content-Type': asset.type + '; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'});
        return res.end(asset.source);
      }
      if (req.method === 'GET' && sceneDirectory && path.startsWith(scenePrefix)) {
        const name = path.slice(scenePrefix.length);
        const type = sceneFiles.get(name);
        if (!type) return json(res, 404, { error: '场景资源不存在' });
        const bytes = readFileSync(join(sceneDirectory, name));
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Security-Policy': scenePolicy, 'X-Content-Type-Options': 'nosniff' });
        res.end(bytes);
        return;
      }
      const assets = { '/home-preview.webp': ['home-preview.webp', 'image/webp'], '/qiju-places.js': ['qiju-places.js', 'text/javascript'], '/conversation-starter.js': ['conversation-starter.js', 'text/javascript'], '/': ['index.html', 'text/html'], '/chat-display.js':['chat-display.js','text/javascript'], '/dialogue-reading.js': ['dialogue-reading.js', 'text/javascript'], '/app.js': ['app.js', 'text/javascript'], '/saved-persona.js': ['saved-persona.js', 'text/javascript'], '/temporary-chat.js': ['temporary-chat.js', 'text/javascript'], '/temporary-chat.css': ['temporary-chat.css', 'text/css'], '/style.css': ['style.css', 'text/css'], '/reading-style.css': ['reading-style.css', 'text/css'], '/appearance.js': ['appearance.js', 'text/javascript'], '/appearance.css': ['appearance.css', 'text/css'], '/icon.svg': ['icon.svg','image/svg+xml'], '/icon.ico': ['icon.ico','image/x-icon'], '/icon-256.png': ['icon-256.png','image/png'], '/manifest.webmanifest': ['manifest.webmanifest','application/manifest+json'] };
      assets['/tavern-ui.js'] = ['tavern-ui.js','text/javascript'];
      assets['/tavern-ui.css'] = ['tavern-ui.css','text/css'];
      if (req.method !== 'GET' || !Object.hasOwn(assets,path)) return json(res, 404, { error: '页面不存在' });
      const [file, type] = assets[path];
      let content = readFileSync(join(project, 'public', file), type.startsWith('image/') && type !== 'image/svg+xml' ? undefined : 'utf8');
      if (file === 'index.html') content = content.replace('__AGENT_TOKEN__', csrf);
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", 'X-Content-Type-Options': 'nosniff' }); res.end(content);
    } catch (e) { if (!res.headersSent) json(res, e.status || 400, { error: e.message }); else res.end(); }
  };
  dispatch = onRequest;
  const actualPort = server.address().port;
  return { server, store, agent, sync, url: `http://127.0.0.1:${actualPort}`, close };
  } catch (e) { await new Promise(r => server.close(r)); store?.close(); throw e; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startApp().then(app => {
    console.log(`PERCH_READY ${app.url}`);
    const stop = async () => { await app.close(); process.exit(0); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  }).catch(e => { console.error(`启动失败：${e.message}`); process.exitCode = 1; });
}
