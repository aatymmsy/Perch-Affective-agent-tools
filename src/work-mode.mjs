import { id } from './store.mjs';
const questionRuntimes = new WeakMap();

export const ASK_USER = Object.freeze({ type: 'function', function: { name: 'ask_user',
  description: '缺少完成任务所必需的信息时向用户提出一个简短问题，等待用户回答或跳过。不是工具权限审批，不可代替已有操作批准。',
  parameters: { type: 'object', properties: { question: { type: 'string', description: '一个明确、必要的问题，最多2000字' },
    choices: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 6, description: '可选的2至6个简短选项；用户也可以自由回答' } },
    required: ['question'], additionalProperties: false } } });

export function validateWorkOption(value) {
  if (value !== undefined && typeof value !== 'boolean') throw new Error('工作模式参数应为布尔值');
}
export function actionableWork(text) {
  if (typeof text !== 'string' || /^(?:如果|假如|要是|能否解释|解释|如何|怎么|为什么|聊聊|你觉得|假设)/.test(text.trim())) return false;
  return /^(?:(?:请|帮我|麻烦你|麻烦|现在|直接|先)\s*)?(?:读取|列出|遍历|新建|创建|修改|修复|重构|编译|运行|执行|测试|检查|编辑|删除|保存|导出)[^\n]{0,160}(?:文件|目录|文件夹|代码|脚本|项目|命令|单元测试|[A-Za-z]:[\\/]|\.(?:m?js|ts|py|java|json|md|txt|html|css)\b)/.test(text.trim());
}
export function prepareWork(session, text, options, ceiling = 32768) {
  validateWorkOption(options.work);
  if (options.diary || session.pendingDiary || options.firstSpeak) return null;
  if (options.retry) {
    if (!session.pendingWork) return null;
    if (!Number.isInteger(ceiling) || ceiling < 256 || ceiling > 131072) throw new Error('工作输出上限超出有效范围');
    const prior = structuredClone(session.pendingWork);
    prior.profile.maxTokens = Math.min(ceiling, prior.profile.maxTokens);
    return prior;
  }
  if (!(options.work ?? actionableWork(text))) return null;
  if (!Number.isInteger(ceiling) || ceiling < 256 || ceiling > 131072) throw new Error('工作输出上限超出有效范围');
  const profile = structuredClone(session.profile);
  profile.maxTokens = ceiling;
  return { id: id(), profile, round: 0, createdAt: Date.now() };
}

export function lastMessageId(store, sessionId) {
  try { return store.lastChatMessageId?.(sessionId) || store.chatView(sessionId).messages.at(-1)?.id; } catch { return undefined; }
}
export function workProgress(store, session, work, emit, phase, text, extra = {}) {
  if (!work) return;
  const progress = store.put('work_event', { id: id(), sessionId: session.id, workId: work.id,
    startMessageId: work.startMessageId, round: work.round, phase, state: 'running', text, createdAt: Date.now(), ...extra });
  emit({ type: 'work_progress', progress });
}
const toolNames = { files_read: '读取文件', files_list: '查看目录', files_view_image: '查看图片', files_write: '写入文件',
  command_run: '执行命令', history_read: '回查记录', memory_search: '查询记忆', memory_save: '保存记忆', diary_read: '读取日记', ask_user: '等待你的回答' };
export const toolLabel = name => toolNames[name] || '处理工具步骤';
export function workQuestions(store) {
  if (!questionRuntimes.has(store) || questionRuntimes.get(store).closed) questionRuntimes.set(store, new WorkQuestions(store));
  return questionRuntimes.get(store);
}

const conflict = message => Object.assign(new Error(message), { status: 409 });
const cancelled = () => Object.assign(new Error('任务已停止，问题已取消；没有代替用户作答'), { workQuestionCancelled: true });
function questionInput(call) {
  const args = JSON.parse(call.function.arguments || '{}');
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !['question', 'choices'].includes(key)) ||
      typeof args.question !== 'string' || !args.question.trim() || args.question.length > 2000) throw new Error('提问需要一个不超过2000字的明确问题');
  if (args.choices !== undefined && (!Array.isArray(args.choices) || args.choices.length < 2 || args.choices.length > 6 ||
      args.choices.some(value => typeof value !== 'string' || !value.trim() || value.length > 200) || new Set(args.choices).size !== args.choices.length))
    throw new Error('提问选项应为2至6个不同的简短文本');
  return { text: args.question.trim(), ...(args.choices ? { choices: [...args.choices] } : {}) };
}

export class WorkQuestions {
  constructor(store) {
    this.store = store; this.pending = new Map(); this.closed = false;
    for (const question of store.list('work_question').filter(row => row.status === 'pending')) {
      store.put('work_question', { ...question, status: 'cancelled', decidedAt: Date.now() });
      const session = store.get('session', question.sessionId);
      if (session?.pendingQuestion?.id === question.id) { delete session.pendingQuestion; store.put('session', session); }
    }
  }
  request(session, work, call, signal, emit) {
    if (!work || this.closed || signal.aborted) return Promise.reject(cancelled());
    const input = questionInput(call);
    const question = { id: id(), sessionId: session.id, workId: work.id, toolCallId: call.id,
      ...input, status: 'pending', createdAt: Date.now() };
    return new Promise((resolve, reject) => {
      const finish = (status, answer) => {
        if (!this.pending.delete(question.id)) return;
        signal.removeEventListener('abort', abort);
        try {
          this.store.put('work_question', { ...question, status, ...(status === 'answered' ? { answer } : {}), decidedAt: Date.now() });
          if (session.pendingQuestion?.id === question.id) { delete session.pendingQuestion; this.store.put('session', session); }
          emit({ type: 'question_result', id: question.id, status, ...(status === 'answered' ? { answer } : {}) });
          if (status === 'answered') resolve(answer === null ? { skipped: true, answer: null } : { answer });
          else reject(cancelled());
        } catch (error) { reject(error); }
      };
      const abort = () => finish('cancelled');
      try {
        this.store.put('work_question', question); session.pendingQuestion = question; this.store.put('session', session);
        this.pending.set(question.id, { question, finish }); signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort(); else emit({ type: 'question', question: structuredClone(question) });
      } catch (error) { this.pending.delete(question.id); signal.removeEventListener('abort', abort); reject(error); }
    });
  }
  answer(sessionId, { questionId, answer } = {}) {
    const entry = this.pending.get(questionId), session = this.store.get('session', sessionId);
    if (!entry || entry.question.sessionId !== sessionId || !session || session.closed || session.pendingQuestion?.id !== questionId)
      throw conflict('问题已处理、取消或过期，请刷新');
    if (answer !== null && (typeof answer !== 'string' || !answer.trim() || answer.length > 10000))
      throw Object.assign(new Error('请填写不超过10000字的回答，或跳过此问题'), { status: 400 });
    entry.finish('answered', answer === null ? null : answer.trim());
    return { ok: true };
  }
  close() { this.closed = true; for (const entry of [...this.pending.values()]) entry.finish('cancelled'); }
}
