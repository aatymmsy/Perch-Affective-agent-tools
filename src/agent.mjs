import { completion } from './provider.mjs';
import { executeTool } from './tools.mjs';
import { rememberChat, forgetMemory } from './memory.mjs';
import { messageContent, contentText, contextChars } from './images.mjs';
import { id, hash } from './store.mjs';
import { isTurn, modelHistory, prepareContext } from './context.mjs';
import { addAdultStyleContext, planAdultStyle } from './adult-style.mjs';
import { worldInfoBooks } from './world-info-library.mjs';
import { sessionChatPersona } from './user-persona.mjs';
import { activeTavern, prepareTavernTurn } from './tavern-engine.mjs';
import { TOOLS } from './tools.mjs';
import { diarySummaries } from './diary-summary.mjs';
import { validateChatScene, addChatSceneContext } from './chat-scene.mjs';
import { ASK_USER, actionableWork, validateWorkOption, prepareWork, workProgress, workQuestions, lastMessageId, toolLabel } from './work-mode.mjs';
import { validDiaryTimestamp, diaryWritingTime, cleanDiaryWritingTime, stampDiary } from './diary-format.mjs';
import '../public/conversation-starter.js';
const starter = globalThis.MeijuConversationStarter;
const scanWorldHistory = history => history.filter(row => row.role === 'user'
  ? isTurn(row) && contentText(row.content) !== starter.request : row.role === 'assistant' && !row.tool_calls?.length);
const recoverable = session => ['error', 'interrupted'].includes(session.status);

function repairToolTail(store, sessionId, history) {
  // A tool call and all of its receipts must precede the next user turn.
  // Check just this batch because some servers reuse call IDs across turns.
  const index = history.findLastIndex(row => row.role !== 'tool');
  const calls = history[index]?.tool_calls;
  if (!calls?.length) return;
  const answered = new Set(history.slice(index + 1).map(m => m.tool_call_id));
  for (const call of calls) if (!answered.has(call.id)) {
    const receipt = { role: 'tool', tool_call_id: call.id, content: JSON.stringify({
      error: '上次执行中断，工具结果未知。请检查实际状态后决定是否重新调用。'
    }) };
    store.append(sessionId, receipt);
    history.push(receipt);
    answered.add(call.id);
  }
}

// Validation, abandoning a failed diary draft, closing tool calls, and the
// new turn form one transaction. Invalid input leaves the retry path intact.
function startTurn(store, session, text, options, ceiling) {
  const failed = recoverable(session), retry = !!options.retry;
  if (retry && !failed) throw new Error('此会话没有待重试任务');
  if (!retry && session.pendingDiary) session = store.clearFailedDiary(session.id, DIARY_REQUEST);
  const diaryMode = retry ? Boolean(session.pendingDiary) : Boolean(options.diary);
  const work = prepareWork(session, text, options, ceiling);
  const tavern = !work && !diaryMode ? activeTavern(store, session) : null;
  const history = store.messages(session.id);
  repairToolTail(store, session.id, history);
  if (!retry) {
    delete session.pendingWork;
    delete session.pendingQuestion;
    if (failed) session.contextCut = 0;
    if (options.firstSpeak) {
      if (diaryMode) throw new Error('主动开聊不能同时生成日记');
      if (history.length) throw new Error('已有聊天内容，可用空输入发送继续当前对话');
      text = starter.request;
    }
    const last = history.at(-1);
    let answerImported = false;
    if (!text?.trim() && !options.images?.length) {
      answerImported = last?.role === 'user' && Number.isInteger(last.tavernFloor);
      const canContinue = last?.role === 'assistant' && !last.tool_calls?.length;
      if (work || diaryMode || failed || typeof text !== 'string' || (!answerImported && !canContinue))
        throw new Error('消息不能为空');
      text = '';
    }
    if (!answerImported) {
      const row = { role: 'user', content: messageContent(text || '', options.firstSpeak ? [] : options.images) };
      if (failed && last?.role === 'user' && !Number.isInteger(last.tavernFloor) &&
          (isTurn(last) || /^上条回复因输出长度/.test(contentText(last.content)))) row.skipFailedInput = true;
      store.append(session.id, row);
      history.push(row);
    }
    if (session.title === '新会话') session.title = options.firstSpeak ? '随便聊聊' : text?.slice(0, 32) || (options.images?.length ? '图片交流' : '继续聊天');
    session.pendingDiary = diaryMode;
    if (diaryMode) session.pendingDiaryMessageId = store.lastChatMessageId(session.id);
    else { delete session.pendingDiaryTimestamp; delete session.pendingDiaryMessageId; }
  }
  if (diaryMode && !validDiaryTimestamp(session.pendingDiaryTimestamp)) session.pendingDiaryTimestamp = Date.now();
  if (work) {
    work.startMessageId ||= lastMessageId(store, session.id);
    session.pendingWork = work;
  }
  session.status = 'running'; session.error = null;
  store.put('session', session);
  return { session, work, diaryMode, tavern, history: modelHistory(history) };
}

export class Agent {
  constructor(store, getKey, callModel = completion, policy = {}) { this.store = store; this.getKey = getKey; this.callModel = callModel; this.policy = policy; this.running = new Map(); this.diarySummaries = diarySummaries(store); this.questions = workQuestions(store); }
  stop(sessionId) { this.running.get(sessionId)?.abort(); }
  close() { this.questions.close(); return this.diarySummaries.close(); }
  answerQuestion(sessionId, answer) { return this.questions.answer(sessionId, answer); }
  async remove(sessionId, discard = false) {
    const session = this.store.get('session', sessionId);
    if (!session) throw new Error('会话不存在');
    if (discard && session.closed) throw new Error('已写日记的往期会话请只删除聊天历史');
    const running = this.running.get(sessionId);
    if (running && !discard) throw new Error('会话正在运行，请使用删除并脱离');
    if (running) { running.abort(); await running.finished; }
    return this.store.transaction(() => {
      if (discard) for (const memory of this.store.list('memory').filter(m => m.sessionId === sessionId)) forgetMemory(this.store, memory.id);
      this.store.deleteChatBranches(sessionId);
      this.store.db.prepare('DELETE FROM messages WHERE session=?').run(sessionId);
      this.store.db.prepare('DELETE FROM usages WHERE session=?').run(sessionId);
      for (const kind of ['work_event', 'work_question']) for (const row of this.store.list(kind).filter(row => row.sessionId === sessionId))
        this.store.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run(kind, row.id);
      this.store.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run('session', sessionId);
      return { ok: true, discarded: discard };
    });
  }
  async run(sessionId, text, emit = () => {}, options = {}) {
    if (this.running.has(sessionId)) throw new Error('会话正在运行');
    let session = this.store.get('session', sessionId);
    if (!session || session.closed) throw new Error('会话不存在或已经结束');
    if (session.status === 'running') throw new Error('会话正在运行');
    const scene = validateChatScene(options.scene);
    validateWorkOption(options.work);
    if (options.variant !== undefined) return this.runChatVariant(session, text, emit, options, scene);
    if (recoverable(session) && session.pendingDiary && options.diary) options = { ...options, retry: true };
    const controller = new AbortController();
    let finishRun; controller.finished = new Promise(resolve => { finishRun = resolve; });
    this.running.set(sessionId, controller);
    const signal = controller.signal;
    const send = value => { try { emit(value); } catch {} };
    let work = null, started = false;
    const messageEvent = (message, workStage = 'detail') => send({ type: 'message', message, ...(work ? { workId: work.id, workStage } : {}) });
    try {
      const turn = this.store.transaction(() => startTurn(this.store, session, text, options, this.policy.getWorkMaxTokens?.() ?? 32768));
      ({ session, work } = turn);
      const { diaryMode, tavern, history } = turn;
      started = true;
      const userPersona = !work && !diaryMode ? sessionChatPersona(this.store, session) : null;
      try { this.diarySummaries.begin(session); } catch { /* Derived memory cannot block a foreground reply. */ }
      workProgress(this.store, session, work, send, 'start', options.retry ? '继续上次未完成的工作' : '开始处理任务');
      let final = '', continuations = 0, emptyAttempts = 0;
      const turnId = work?.id || id(), profile = work?.profile || session.profile;
      let adultStyle = !work && !diaryMode && !options.firstSpeak
        ? planAdultStyle(session, history, turnId) : null;
      let books = !work && !diaryMode ? worldInfoBooks(this.store) : [];
      const worldHistory = scanWorldHistory(history);
      for (let step = 0; step < 16; step++) {
        if (signal.aborted) throw new Error('任务已停止，已有内容已保留');
        if (work) work.round++;
        let { messages, stats:context, tavernRecall } = prepareContext(this.store, session, {diary:diaryMode,work:!!work,permissions:this.policy.getPermissions?.(),tavern});
        if (!work) messages = addChatSceneContext(this.store, session, messages, scene, { diary: diaryMode });
        messages = addAdultStyleContext(messages, adultStyle);
        const prepared = prepareTavernTurn(tavern, { messages, profile, stats: context, books, userPersona,
          session, history: worldHistory, turnId, adult: Boolean(adultStyle) });
        messages = prepared.messages;
        context.sentChars = contextChars(messages);
        session.contextCut=context.omittedMessages;this.store.put('session',session);
        if (contextChars(messages) > session.profile.maxContextChars) throw new Error('会话已达到上下文保护上限，未删除历史；请新建会话继续');
        send({ type: 'status', text: '正在等待模型…' });
        let tools = session.tools.some(t=>t.function.name==='history_read') ? session.tools : [...session.tools, TOOLS.find(t=>t.function.name==='history_read')];
        if (work) tools = [...tools.filter(t => t.function.name !== 'ask_user'), ASK_USER];
        const chatOnly = Boolean(tavern || prepared.continued);
        if (chatOnly) tools = undefined;
        session.requestPrefixHash=hash({system:messages.filter(m=>m.role==='system'),tools,profile:prepared.profile});this.store.put('session',session);
        const result = await this.callModel(prepared.profile, this.getKey(prepared.profile), messages, tools, signal);
        if (signal.aborted) throw new Error('任务已停止，已有内容已保留');
        const usage = { ...result.usage, turnId, context, purpose:diaryMode?'diary':'chat', requestChars:contextChars(messages), images:messages.reduce((n,m)=>n+(Array.isArray(m.content)?m.content.filter(p=>p.type==='image_url').length:0),0) };
        this.store.usage(sessionId, usage); send({ type: 'usage', usage });
        const raw = result.message;
        if (chatOnly && (raw.tool_calls?.length || raw.function_call)) throw new Error('聊天续写和酒馆聊天不执行工具调用，请通过工作模式发起操作');
        const message = { role: 'assistant', content: typeof raw.content === 'string' ? raw.content : null };
        if (diaryMode && typeof message.content === 'string') message.content = cleanDiaryWritingTime(message.content);
        if (raw.tool_calls?.length) message.tool_calls = raw.tool_calls.map(c => ({ id: c.id, type: 'function', function: { name: c.function.name, arguments: c.function.arguments } }));
        // Preserve provider reasoning fields verbatim when required by compatible endpoints.
        for (const key of ['reasoning_content', 'reasoning', 'refusal']) if (raw[key] !== undefined) message[key] = raw[key];
        if (!globalThis.MeijuSyncEngine.stripMemory(message.content||'').trim() && !message.tool_calls?.length) {
          if (++emptyAttempts <= 1) { send({ type: 'status', text: '模型返回空内容，正在重试一次…' }); continue; }
          throw new Error('模型连续返回空内容，未生成空消息或空日记；可重试');
        }
        emptyAttempts = 0;
        if (tavernRecall) session.tavernRecall = tavernRecall;
        else delete session.tavernRecall;
        if (diaryMode && !message.tool_calls?.length && (!result.finish || ['stop', 'end_turn'].includes(result.finish)))
          message.content = message.content.trimEnd() + '\n\n' + diaryWritingTime(session.pendingDiaryTimestamp);
        if (message.tool_calls?.length) { adultStyle = null; books = []; }
        if (adultStyle && !message.refusal && (!result.finish || ['stop', 'end_turn'].includes(result.finish)))
          message.adultStyleDirection = adultStyle.id;
        this.store.append(sessionId, message); messageEvent(message, !message.tool_calls?.length && (!result.finish || ['stop', 'end_turn'].includes(result.finish)) ? 'final' : 'detail');
        if (message.tool_calls?.length) {
          const images = [];
          let succeeded = 0, failed = 0, skipped = 0;
          const clarification = work && message.tool_calls.find(call => call.function.name === 'ask_user');
          for (const call of message.tool_calls) {
            send({ type: 'tool', name: call.function.name });
            const deferred = clarification && call !== clarification;
            workProgress(this.store, session, work, send, 'tool', deferred ? '本批次先澄清信息，尚未执行此操作' : '正在' + toolLabel(call.function.name), { tool: call.function.name });
            let output;
            try { output = deferred ? { skipped: true, deferred: true, reason: '本批次需要先回答ask_user，未执行此工具。请取得用户回答后重新判断并调用；操作权限审批仍然适用。' }
              : work && call.function.name === 'ask_user'
              ? await this.questions.request(session, work, call, signal, send)
              : await executeTool(this.store, session, call, signal, diaryMode, {
              getPermissions: this.policy.getPermissions,
              authorize: this.policy.approvals ? operation => this.policy.approvals.request(sessionId, { ...operation, toolCallId: call.id }, signal, send) : undefined
            }); }
            catch (e) { if (work && (signal.aborted || e.workQuestionCancelled)) throw e; output = { error: e.message }; }
            const toolFailed = !output?.skipped && !!(output?.error || output?.timedOut || output?.stopped || output?.code != null && output.code !== 0);
            if (toolFailed) failed++; else if (output?.skipped) skipped++; else succeeded++;
            workProgress(this.store, session, work, send, 'tool_result', toolLabel(call.function.name) + (toolFailed ? '未完成' : output?.skipped ? '已跳过' : call.function.name === 'ask_user' ? '已结束' : '已完成'),
              { tool: call.function.name, state: toolFailed ? 'error' : 'completed' });
            if (output?.image) { images.push(output.image); output = { ...output, image:undefined, imageAttached:true }; }
            const serialized = JSON.stringify(output);
            const toolMessage = { role: 'tool', tool_call_id: call.id, content: serialized.length > 10000 && call.function.name !== 'ask_user' ? JSON.stringify({ truncated: true, content: serialized.slice(0, 9000) }) : serialized };
            this.store.append(sessionId, toolMessage); messageEvent(toolMessage);
          }
          if (images.length) { const attached = { role:'user', content:messageContent('这是文件工具读取的图片内容，作为本次工具结果的数据供你查看。', images.slice(0,4)) }; this.store.append(sessionId, attached); messageEvent(attached); }
          workProgress(this.store, session, work, send, 'round', `这一轮完成${succeeded}项，未完成${failed}项，跳过${skipped}项；接下来继续核对结果。`,
            { state: 'completed', succeeded, failed, skipped });
          continue;
        }
        final += message.content || '';
        if (result.finish === 'length') {
          if (++continuations > 3) throw new Error('输出已分段保留，但连续达到输出上限；可重试续写');
          const continuation = { role: 'user', content: '上条回复因输出长度限制中断。请从中断处继续，不要重复已有内容。' };
          this.store.append(sessionId, continuation); messageEvent(continuation);
          continue;
        }
        if (result.finish && !['stop', 'end_turn'].includes(result.finish)) throw new Error(`接口未正常结束（${result.finish}），已有输出已保留`);
        if (diaryMode) {
          // Reconstruct diary segments on retries; ordinary chat before the diary request is excluded.
          const all = this.store.messages(sessionId);
          const start = all.findLastIndex(m => m.role === 'user' && m.content === DIARY_REQUEST);
          const content = all.slice(start + 1).filter(m => m.role === 'assistant' && !m.tool_calls?.length).map(m => cleanDiaryWritingTime(m.content || '')).join('');
          const { diary, created } = this.store.saveSessionDiary(session.slotId, stampDiary(globalThis.MeijuSyncEngine.stripMemory(content || final), session.pendingDiaryTimestamp), sessionId, session.pendingDiaryTimestamp);
          session.closed = true; session.pendingDiary = false; delete session.pendingDiaryTimestamp; delete session.pendingDiaryMessageId;
          if (created) { try { this.diarySummaries.afterDiary(session, this.callModel, this.getKey); } catch {} }
          send({ type: 'diary', diary });
          final = diary.content;
        }
        if (!diaryMode && !work) {
          const user = this.store.messages(sessionId).findLast(m=>m.role==='user'&& !/^上条回复因输出长度|^这是文件工具/.test(contentText(m.content)));
          rememberChat(this.store, session.slotId, sessionId, user?.content === starter.request ? '' : user?.content || '', final);
        }
        const finalMessageId = work ? lastMessageId(this.store, sessionId) : undefined;
        session.status = 'idle'; delete session.pendingWork; this.store.put('session', session);
        workProgress(this.store, session, work, send, 'complete', '本轮工作回复已完成', { state: 'completed', finalMessageId });
        send({ type: 'done', ...(work ? { workId: work.id, messageId: finalMessageId } : {}) }); return { content: globalThis.MeijuSyncEngine.stripMemory(final) };
      }
      throw new Error('达到单次工具调用轮数上限，进度已保存；可重试继续');
    } catch (e) {
      if (started) { session.status = 'error'; session.error = e.message; this.store.put('session', session); }
      try { workProgress(this.store, session, work, send, 'error', signal.aborted ? '任务已停止，已有工作记录已保留' : '本轮任务未完成，可以重试',
        { state: signal.aborted ? 'cancelled' : 'error', lastMessageId: lastMessageId(this.store, sessionId) }); } catch {}
      send({ type: 'error', error: e.message }); throw e;
    } finally { this.running.delete(sessionId); finishRun(); try { this.diarySummaries.finish(sessionId); } catch {} }
  }
  async runChatVariant(original, text, emit, options, scene = validateChatScene(options.scene)) {
    const variant = options.variant;
    if (!variant || !['edit', 'regenerate'].includes(variant.action) || !variant.messageId)
      throw new Error('消息版本操作无效');
    if (options.diary || (original.pendingDiary && !recoverable(original)) || options.retry || options.firstSpeak)
      throw new Error('请先完成当前聊天或日记，再修改消息版本');
    const sessionId = original.id, controller = new AbortController();
    let finishRun; controller.finished = new Promise(resolve => { finishRun = resolve; });
    this.running.set(sessionId, controller);
    const signal = controller.signal, send = value => { try { emit(value); } catch {} };
    let stage, committed = false, work = null;
    try {
      stage = this.store.beginChatVariant(sessionId, { action: variant.action, messageId: variant.messageId,
        expectedRevision: variant.expectedRevision, text, images: options.images });
      const store = stage.store, session = stage.session;
      work = prepareWork(session, text, options, this.policy.getWorkMaxTokens?.() ?? 32768);
      if (work) {
        const view = this.store.chatView(sessionId), target = view.messages.findIndex(row => row.id === variant.messageId);
        work.startMessageId = view.messages.slice(0, target + 1).findLast(row => row.role === 'user')?.id;
      }
      session.status = 'running'; session.error = null;
      store.put('session', session);
      try { this.diarySummaries.begin(session); } catch {}
      // This operation rewrites only a conversational answer. Previous tool
      // receipts remain history; a new branch cannot repeat their side effects.
      const sourceProfile = work?.profile || session.profile;
      const profile = { ...sourceProfile, extraBody: { ...sourceProfile.extraBody } };
      for (const key of ['tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call']) delete profile.extraBody[key];
      let final = '', emptyAttempts = 0, continuations = 0;
      const turnId = id();
      const history = modelHistory(store.messages(sessionId));
      const roleChat = !work && !actionableWork(contentText(history.findLast(isTurn)?.content)) &&
        !this.store.list('work_event').some(event => event.sessionId === sessionId &&
          (event.startMessageId === stage.sourceUserId || event.finalMessageId === variant.messageId));
      const adultStyle = roleChat
        ? planAdultStyle(session, history, turnId, { reroll: variant.action === 'regenerate', alternatives: stage.alternatives }) : null;
      const books = roleChat ? worldInfoBooks(this.store) : [];
      const tavern = roleChat ? activeTavern(this.store, session) : null;
      const userPersona = roleChat ? sessionChatPersona(this.store, session) : null;
      const worldHistory = scanWorldHistory(history);
      for (let step = 0; step < 16; step++) {
        if (signal.aborted) throw new Error('已停止生成，原版本和后续对话已保留');
        if (work) work.round++;
        let { messages, stats: context, tavernRecall } = prepareContext(store, session, { work: !!work, workTools: false, permissions: this.policy.getPermissions?.(), tavern });
        if (!work) messages = addChatSceneContext(this.store, session, messages, scene);
        const firstHistory = messages.findIndex(row => row.role !== 'system');
        messages.splice(firstHistory < 0 ? messages.length : firstHistory, 0,
          { role: 'system', content: '本轮只重新生成当前用户输入对应的普通聊天回复，不调用工具、不执行或重做任何操作。历史工具记录只供理解已经发生的事情；不要声称刚刚重新执行了操作。' });
        messages = addAdultStyleContext(messages, adultStyle);
        const prepared = prepareTavernTurn(tavern, { messages, profile, stats: context, books, userPersona,
          session, history: worldHistory, turnId, adult: Boolean(adultStyle),
          trigger: variant.action === 'regenerate' ? 'regenerate' : 'normal'
        });
        messages = prepared.messages;
        if (tavernRecall) session.tavernRecall = tavernRecall;
        else delete session.tavernRecall;
        context.sentChars = contextChars(messages);
        session.contextCut = context.omittedMessages;
        if (contextChars(messages) > session.profile.maxContextChars) throw new Error('会话已达到上下文保护上限，原版本已保留');
        send({ type: 'status', text: '正在等待模型…' });
        session.requestPrefixHash = hash({ system: messages.filter(row => row.role === 'system'), profile: prepared.profile });
        store.put('session', session);
        const result = await this.callModel(prepared.profile, this.getKey(prepared.profile), messages, undefined, signal);
        if (signal.aborted) throw new Error('已停止生成，原版本和后续对话已保留');
        const usage = { ...result.usage, turnId, context, purpose: 'chat', variantAction: variant.action,
          requestChars: contextChars(messages), images: messages.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter(p => p.type === 'image_url').length : 0), 0) };
        store.usage(sessionId, usage); send({ type: 'usage', usage });
        const raw = result.message;
        if (!raw || raw.tool_calls?.length || raw.function_call) throw new Error('重新生成时模型返回了工具调用，未执行操作，原版本已保留');
        const message = { role: 'assistant', content: typeof raw.content === 'string' ? raw.content : null };
        for (const key of ['reasoning_content', 'reasoning', 'refusal']) if (raw[key] !== undefined) message[key] = raw[key];
        if (!globalThis.MeijuSyncEngine.stripMemory(message.content || '').trim()) {
          if (++emptyAttempts <= 1) { send({ type: 'status', text: '模型返回空内容，正在重试一次…' }); continue; }
          throw new Error('模型连续返回空内容，原版本已保留');
        }
        emptyAttempts = 0;
        if (adultStyle && !message.refusal && (!result.finish || ['stop', 'end_turn'].includes(result.finish)))
          message.adultStyleDirection = adultStyle.id;
        store.append(sessionId, message); send({ type: 'message', message,
          ...(work ? { workId: work.id, workStage: !result.finish || ['stop', 'end_turn'].includes(result.finish) ? 'final' : 'detail' } : {}) });
        final += message.content || '';
        if (result.finish === 'length') {
          if (++continuations > 3) throw new Error('回复仍未完整，原版本和后续对话已保留');
          const continuation = { role: 'user', content: '上条回复因输出长度限制中断。请从中断处继续，不要重复已有内容。' };
          store.append(sessionId, continuation); send({ type: 'message', message: continuation, ...(work ? { workId: work.id, workStage: 'detail' } : {}) }); continue;
        }
        if (result.finish && !['stop', 'end_turn'].includes(result.finish)) throw new Error(`接口未正常结束（${result.finish}），原版本已保留`);
        if (signal.aborted) throw new Error('已停止生成，原版本和后续对话已保留');
        const user = store.messages(sessionId).findLast(m => m.role === 'user' && !/^上条回复因输出长度|^这是文件工具/.test(contentText(m.content)));
        session.status = 'idle'; session.error = null; delete session.pendingWork; store.put('session', session);
        const published = await stage.commit(); committed = true;
        // Publish first. Failed/cancelled drafts cannot create durable notes, and
        // an optional memory failure cannot turn a committed reply into failure.
        try { if (!work) {
          rememberChat(this.store, session.slotId, sessionId, user?.content === starter.request ? '' : user?.content || '', final);
        } } catch {}
        try { if (work) {
          if (variant.action === 'edit') work.startMessageId = published?.messageId || work.startMessageId;
          workProgress(this.store, session, work, send, 'start', '已重新整理所选消息的回复，没有重复执行工具');
          workProgress(this.store, session, work, send, 'complete', '所选消息的新回复已保存', { state: 'completed', finalMessageId: lastMessageId(this.store, sessionId) });
        } } catch {}
        send({ type: 'done', ...(published?.messageId ? { messageId: published.messageId } : {}), ...(work ? { workId: work.id } : {}) });
        return { content: globalThis.MeijuSyncEngine.stripMemory(final) };
      }
      throw new Error('重新生成未完整结束，原版本已保留');
    } catch (error) {
      if (!committed) { try { stage?.rollback(); } catch {} }
      send({ type: 'error', error: error.message }); throw error;
    } finally {
      this.running.delete(sessionId); finishRun();
      try { this.diarySummaries.finish(sessionId); } catch {}
    }
  }
}
export const DIARY_REQUEST = '请结束本次会话，并以本会话人设指定的作者和视角生成一篇日记。概括实际发生的交流、工作、感受与关键进展；不要直接粘贴对话，不要虚构未发生的事件。只输出日记正文。';
