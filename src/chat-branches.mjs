import { randomUUID } from 'node:crypto';
import { contentText, messageContent } from './images.mjs';
import { History } from './tavern-codecs.mjs';
import { rememberTavernEnd } from './tavern-store.mjs';
import '../public/conversation-starter.js';

const clone = value => structuredClone(value);
const internalUser = message => message.role === 'user' && (/^上条回复因输出长度|^这是文件工具/.test(contentText(message.content)) || globalThis.MeijuConversationStarter.isCue(message));
const turnUser = message => message.role === 'user' && !/^上条回复因输出长度|^这是文件工具/.test(contentText(message.content));
const realUser = message => turnUser(message) && message.content !== '' && !globalThis.MeijuConversationStarter.isCue(message);
const tavernState = source => ({ tavernEnd: source.tavernEnd, tavernRecall: source.tavernRecall });
const problem = text => { throw new Error(text); };
const failed = session => session.status === 'error' || session.status === 'interrupted';

// Only a title derived from the first input follows its selected version.
// Imported histories and named conversations keep their own titles.
function followFirstInput(session, previous, current) {
  if (session.originId || !previous || !current || !realUser(previous) || previous.content === current.content) return;
  const title = message => contentText(message.content).slice(0, 32) || '图片交流';
  if (session.title === title(previous) || (session.title === '图片交流' && Array.isArray(previous.content)))
    session.title = title(current);
}

// Retry belongs to the branch that failed. A new variant must neither run a
// pending task nor discard the original branch's ability to resume it.
function branchState(session) {
  const { status, error, pendingWork, pendingDiary, pendingDiaryTimestamp, pendingDiaryMessageId } = session;
  const retry = failed(session) ? { status, error, pendingWork, pendingDiary, pendingDiaryTimestamp, pendingDiaryMessageId } : undefined;
  return { ...tavernState(session), retry };
}
function readySession(source) {
  const next = { ...source, contextCut: 0, status: 'idle', error: null };
  delete next.pendingWork;
  delete next.pendingQuestion;
  if (next.pendingDiary) next.pendingDiary = false;
  delete next.pendingDiaryTimestamp;
  delete next.pendingDiaryMessageId;
  return next;
}
function diaryStart(rows, session) {
  if (!session?.pendingDiary) return rows.length;
  const index = rows.findLastIndex(row => turnUser(row.message));
  if (index < 0 || (session.pendingDiaryMessageId && rows[index].id !== session.pendingDiaryMessageId)) return -1;
  return index;
}

// Legacy message rows remain unchanged. Branches share immutable message
// nodes; only their ordered node IDs, usage snapshots and active head change.
export class ChatBranches {
  constructor(store) {
    this.store = store; this.db = store.db; this.stages = new Map();
    this.db.exec(`CREATE TABLE IF NOT EXISTS chat_nodes (id TEXT PRIMARY KEY, session TEXT NOT NULL, group_id TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_node_session ON chat_nodes(session);
      CREATE TABLE IF NOT EXISTS chat_branches (id TEXT PRIMARY KEY, session TEXT NOT NULL, parent_id TEXT, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_branch_session ON chat_branches(session);
      CREATE TABLE IF NOT EXISTS chat_heads (session TEXT PRIMARY KEY, branch_id TEXT NOT NULL, revision INTEGER NOT NULL);`);
  }
  atomic(fn) { return this.db.isTransaction ? fn() : this.store.transaction(fn); }
  head(session) { return this.db.prepare('SELECT branch_id AS branchId, revision FROM chat_heads WHERE session=?').get(session); }
  legacy(session) { return this.db.prepare('SELECT seq,json FROM messages WHERE session=? ORDER BY seq').all(session).map(row => ({ id: `message-${row.seq}`, groupId: `message-${row.seq}`, message: JSON.parse(row.json) })); }
  legacyUsage(session) { return this.db.prepare('SELECT json FROM usages WHERE session=? ORDER BY seq').all(session).map(row => JSON.parse(row.json)); }
  branch(session, branchId) {
    const row = this.db.prepare('SELECT json FROM chat_branches WHERE session=? AND id=?').get(session, branchId);
    return row ? JSON.parse(row.json) : problem('聊天分支不存在，原记录已保留');
  }
  records(session, head = this.head(session)) {
    if (!head) return this.legacy(session);
    const rows = this.db.prepare(`SELECT n.id,n.group_id,n.json FROM chat_branches b, json_each(b.json,'$.nodeIds') path
      JOIN chat_nodes n ON n.id=path.value AND n.session=b.session
      WHERE b.session=? AND b.id=? ORDER BY CAST(path.key AS INTEGER)`).all(session, head.branchId);
    if (rows.length !== this.branch(session, head.branchId).nodeIds.length) problem('聊天分支记录异常，原记录已保留');
    return rows.map(row => ({ id: row.id, groupId: row.group_id, message: JSON.parse(row.json) }));
  }
  messages(session) { return this.records(session).map(row => row.message); }
  lastMessageId(session) {
    const head = this.head(session);
    if (head) {
      const row = this.db.prepare("SELECT json_extract(json,'$.nodeIds[#-1]') AS id FROM chat_branches WHERE session=? AND id=?").get(session, head.branchId);
      if (!row) problem('聊天分支不存在，原记录已保留');
      return row.id ?? null;
    }
    const row = this.db.prepare('SELECT seq FROM messages WHERE session=? ORDER BY seq DESC LIMIT 1').get(session);
    return row ? `message-${row.seq}` : null;
  }
  usages(session) { const head = this.head(session); return head ? this.branch(session, head.branchId).usages : this.legacyUsage(session); }
  revision(session) { return this.head(session)?.revision ?? Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS revision FROM messages WHERE session=?').get(session).revision); }
  writeBranch(session, branchId, value, parentId = undefined) {
    if (parentId !== undefined) this.db.prepare('INSERT INTO chat_branches VALUES (?,?,?,?)').run(branchId, session, parentId, JSON.stringify(value));
    else this.db.prepare('UPDATE chat_branches SET json=? WHERE session=? AND id=?').run(JSON.stringify(value), session, branchId);
  }
  addNode(session, row) { this.db.prepare('INSERT INTO chat_nodes VALUES (?,?,?,?)').run(row.id, session, row.groupId, JSON.stringify(row.message)); }
  ensureHead(session) {
    let head = this.head(session); if (head) return head;
    const rows = this.legacy(session), branchId = randomUUID(), revision = this.revision(session);
    for (const row of rows) this.addNode(session, row);
    this.writeBranch(session, branchId, { nodeIds: rows.map(row => row.id), usages: this.legacyUsage(session), createdAt: Date.now(), updatedAt: Date.now() }, null);
    this.db.prepare('INSERT INTO chat_heads VALUES (?,?,?)').run(session, branchId, revision);
    return { branchId, revision };
  }
  append(session, message) {
    if (this.stages.has(session)) problem('会话正在生成新版本');
    return this.atomic(() => {
      const result = this.db.prepare('INSERT INTO messages(session,json) VALUES (?,?)').run(session, JSON.stringify(message));
      const head = this.head(session); if (!head) return;
      const key = `message-${result.lastInsertRowid}`, branch = this.branch(session, head.branchId);
      this.addNode(session, { id: key, groupId: key, message }); branch.nodeIds.push(key); branch.updatedAt = Date.now();
      this.writeBranch(session, head.branchId, branch);
      this.db.prepare('UPDATE chat_heads SET revision=revision+1 WHERE session=?').run(session);
    });
  }
  usage(session, value) {
    if (this.stages.has(session)) problem('会话正在生成新版本');
    return this.atomic(() => {
      this.db.prepare('INSERT INTO usages(session,json) VALUES (?,?)').run(session, JSON.stringify(value));
      const head = this.head(session); if (!head) return;
      const branch = this.branch(session, head.branchId); branch.usages.push(clone(value));
      this.writeBranch(session, head.branchId, branch);
      this.db.prepare('UPDATE chat_heads SET revision=revision+1 WHERE session=?').run(session);
    });
  }
  action(rows, index, tavern = false) {
    const message = rows[index].message;
    if (realUser(message)) return 'edit';
    if (message.role !== 'assistant' || message.tool_calls?.length || typeof message.content !== 'string' || !message.content.trim()) return null;
    // A length-limited segment belongs to the completed reply which follows it.
    if (rows[index + 1] && internalUser(rows[index + 1].message) && /^上条回复因输出长度/.test(contentText(rows[index + 1].message.content))) return null;
    return tavern || rows.slice(0, index).some(row => turnUser(row.message)) ? 'regenerate' : null;
  }
  view(session, state = this.store.get('session', session)) {
    const head = this.head(session), rows = this.records(session, head), groups = new Map();
    const diary = diaryStart(rows, state);
    const nodes = new Map(this.db.prepare('SELECT id,group_id,rowid AS ordinal FROM chat_nodes WHERE session=?').all(session).map(row => [row.id, { groupId: row.group_id, ordinal: Number(row.ordinal) }]));
    const branches = this.db.prepare('SELECT id,json FROM chat_branches WHERE session=? ORDER BY rowid').all(session).map(row => ({ id: row.id, ...JSON.parse(row.json) }));
    for (const branch of branches.sort((a, b) => a.updatedAt - b.updatedAt)) for (const key of branch.nodeIds) {
      const group = nodes.get(key)?.groupId; if (!groups.has(group)) groups.set(group, new Map());
      groups.get(group).set(key, { id: key, branchId: branch.id });
    }
    return { revision: this.revision(session), branchId: head?.branchId ?? null, messages: rows.map((row, index) => {
      const versions = [...(groups.get(row.groupId)?.values() || [{ id: row.id, branchId: null }])].sort((a, b) => (nodes.get(a.id)?.ordinal ?? 0) - (nodes.get(b.id)?.ordinal ?? 0));
      const selected = versions.findIndex(version => version.id === row.id);
      const action = index < diary ? this.action(rows, index, !!state?.tavernIdentity) : null;
      return { ...clone(row.message), id: row.id, action, variants: { groupId: row.groupId, selectedId: row.id, index: selected, count: versions.length, versions } };
    }) };
  }
  mutable(session) {
    const value = this.store.get('session', session);
    if (!value) problem('会话不存在');
    if (value.closed) problem('会话已结束，请新建会话');
    if (value.status === 'running' || this.stages.has(session)) problem('会话正在运行');
    if (value.pendingDiary && !failed(value)) problem('请先处理未完成的日记');
    return value;
  }
  clearFailedDiary(session, request) {
    return this.atomic(() => {
      const state = this.mutable(session);
      if (!failed(state) || !state.pendingDiary) problem('没有可撤回的失败日记请求');
      const rows = this.records(session), start = diaryStart(rows, state);
      // Old sessions have no marker. Only remove an exact match at the last
      // user turn, never an earlier request followed by ordinary messages.
      if (start < 0 || (!state.pendingDiaryMessageId && (!request || rows[start].message.content !== request)))
        problem('无法定位未完成的日记请求，已保留原会话');
      const next = readySession(state), head = this.ensureHead(session);
      const branch = this.branch(session, head.branchId);
      // Detach the unfinished tail only from the active path. Preserve all
      // immutable message rows, alternate branches and billed usage.
      branch.nodeIds.length = start;
      this.writeBranch(session, head.branchId, { ...branch, ...branchState(next), updatedAt: Date.now() });
      this.db.prepare('UPDATE chat_heads SET revision=revision+1 WHERE session=?').run(session);
      return this.store.put('session', next);
    });
  }
  checkRevision(session, expected) {
    if (expected !== undefined && (!Number.isInteger(expected) || expected !== this.revision(session))) problem('聊天版本已变化，请刷新后重试');
  }
  completeTools(rows) {
    const pending = new Set();
    for (const { message } of rows) {
      if (message.role === 'assistant') for (const call of message.tool_calls || []) pending.add(call.id);
      if (message.role === 'tool') { if (!pending.delete(message.tool_call_id)) problem('目标之前的工具记录不完整，不能修改此分支'); }
    }
    if (pending.size) problem('目标之前的工具记录不完整，不能修改此分支');
  }
  begin(session, options) {
    const original = this.mutable(session); this.checkRevision(session, options.expectedRevision);
    const initialRevision = this.revision(session);
    if (!['edit', 'regenerate'].includes(options.action)) problem('无效的聊天版本操作');
    const rows = this.records(session), index = rows.findIndex(row => row.id === options.messageId);
    if (index < 0 || index >= diaryStart(rows, original) || this.action(rows, index, !!original.tavernIdentity) !== options.action) problem('目标消息不存在或不支持此操作');
    const target = rows[index]; let prefix, changed;
    if (options.action === 'edit') {
      if (typeof options.text !== 'string') problem('消息应为文本');
      let content;
      if (options.images === undefined && Array.isArray(target.message.content)) content = [{ type: 'text', text: options.text }, ...clone(target.message.content.filter(part => part.type !== 'text'))];
      else content = messageContent(options.text, options.images ?? []);
      if (!contentText(content).trim() && !(Array.isArray(content) && content.some(part => part.type === 'image_url'))) problem('消息不能为空');
      changed = { id: randomUUID(), groupId: target.groupId, message: { ...clone(target.message), content } };
      delete changed.message.tavernFloor;
      delete changed.message.tavernReprise;
      prefix = rows.slice(0, index);
    } else {
      // Imported assistant turns can be consecutive. An opening can also
      // span several length-limited segments without a preceding user turn.
      let anchor = index - 1;
      while (anchor >= 0 && !turnUser(rows[anchor].message) &&
        !(original.tavernIdentity && Number.isInteger(rows[anchor].message.tavernFloor))) anchor--;
      if (anchor < 0 && !original.tavernIdentity) problem('未找到对应的用户消息');
      prefix = rows.slice(0, anchor + 1);
    }
    this.completeTools(prefix);
    const head = this.atomic(() => { this.mutable(session); this.checkRevision(session, initialRevision); return this.ensureHead(session); });
    const base = this.branch(session, head.branchId), additions = changed ? [changed] : [], stagedRows = [...prefix, ...additions];
    const alternatives = options.action === 'regenerate'
      ? this.db.prepare('SELECT json FROM chat_nodes WHERE session=? AND group_id=? ORDER BY id = ?, rowid').all(session, target.groupId, target.id).map(row => JSON.parse(row.json))
      : [];
    const sourceUserId = (changed ? target : prefix.findLast(row => turnUser(row.message)))?.id;
    const stage = { id: randomUUID(), sessionId: session, session: readySession(clone(original)), closed: false, committed: false, usageRows: clone(base.usages), alternatives, sourceUserId };
    if (original.tavernIdentity) {
      // Discarded imported turns must also disappear from archive retrieval.
      stage.session.tavernEnd = History.beforeChange(original, target.message);
      delete stage.session.tavernRecall;
    }
    this.stages.set(session, stage);
    const facade = Object.create(this.store);
    facade.messages = key => key === session ? clone(stagedRows.map(row => row.message)) : this.store.messages(key);
    facade.append = (key, message) => {
      if (key !== session) problem('暂存操作不能写入其他会话');
      if (stage.closed || this.stages.get(session) !== stage) problem('聊天版本操作已结束');
      if (message.role === 'tool' || message.tool_calls?.length) problem('新版本仅支持普通聊天，不执行工具');
      const nodeId = randomUUID(), row = { id: nodeId, groupId: nodeId, message: clone(message) };
      additions.push(row); stagedRows.push(row);
    };
    facade.get = (kind, key) => kind === 'session' && key === session ? clone(stage.session) : this.store.get(kind, key);
    facade.put = (kind, value) => { if (kind !== 'session' || value.id !== session) problem('新版本生成不能修改其他存档'); stage.session = clone(value); return value; };
    facade.usage = (key, value) => { if (key !== session || stage.closed) problem('暂存用量的会话不匹配'); stage.usageRows.push(clone(value)); };
    facade.usages = key => key === session ? clone(stage.usageRows) : this.store.usages(key);
    stage.store = facade;
    stage.rollback = () => { if (!stage.closed && this.stages.get(session) === stage) this.stages.delete(session); stage.closed = true; };
    stage.commit = () => {
      if (stage.closed || this.stages.get(session) !== stage) problem('聊天版本操作已结束');
      try {
        this.atomic(() => {
          const current = this.head(session), live = this.store.get('session', session);
          if (!live || live.closed || live.status === 'running' || current?.revision !== head.revision || current?.branchId !== head.branchId) problem('聊天版本已变化，新结果未覆盖原分支');
          const reply = additions.findLast(row => row.message.role === 'assistant' && contentText(row.message.content).trim());
          if (!reply) problem('没有完整的新回复，原分支已保留');
          if (options.action === 'regenerate') reply.groupId = target.groupId;
          if (changed && index === 0) followFirstInput(stage.session, target.message, changed.message);
          const branchId = randomUUID();
          for (const row of additions) this.addNode(session, row);
          this.writeBranch(session, head.branchId, { ...base, ...branchState(live) });
          this.writeBranch(session, branchId, { ...branchState(stage.session), nodeIds: stagedRows.map(row => row.id), usages: stage.usageRows, createdAt: Date.now(), updatedAt: Date.now() }, head.branchId);
          this.db.prepare('UPDATE chat_heads SET branch_id=?,revision=revision+1 WHERE session=?').run(branchId, session);
          this.store.put('session', stage.session);
          rememberTavernEnd(this.store, stage.session);
        });
        stage.committed = true;
        const anchor = changed?.id ?? additions.findLast(row => row.message.role === 'assistant').id;
        stage.rollback();
        // Metadata is optional after COMMIT: a read failure must never report a
        // published branch as a failed generation (and invite a duplicate run).
        try { return { ...this.view(session), messageId: anchor }; }
        catch { return { messageId: anchor }; }
      } catch (error) { stage.rollback(); throw error; }
    };
    return stage;
  }
  select(session, options) {
    return this.atomic(() => {
      const live = this.mutable(session); this.checkRevision(session, options.expectedRevision);
      const view = this.view(session), message = view.messages.find(row => row.id === options.messageId);
      const version = message?.variants.versions.find(row => row.id === options.versionId);
      if (!version) problem('消息版本不存在或已变化');
      if (version.id === message.id) return { ...view, messageId: version.id };
      if (!version.branchId) problem('聊天分支不存在');
      this.writeBranch(session, view.branchId, { ...this.branch(session, view.branchId), ...branchState(live) });
      const branch = this.branch(session, version.branchId); branch.updatedAt = Date.now();
      this.writeBranch(session, version.branchId, branch);
      this.db.prepare('UPDATE chat_heads SET branch_id=?,revision=revision+1 WHERE session=?').run(version.branchId, session);
      const selected = { ...readySession(live), ...(live.tavernIdentity ? tavernState(branch) : {}), ...branch.retry };
      const next = this.view(session, selected);
      if (message === view.messages[0]) followFirstInput(selected, message, next.messages[0]);
      this.store.put('session', selected);
      rememberTavernEnd(this.store, selected);
      return { ...next, messageId: version.id };
    });
  }
  has(session) { return Boolean(this.db.prepare('SELECT 1 FROM chat_branches WHERE session=? AND parent_id IS NOT NULL LIMIT 1').get(session)); }
  active(session) { return this.stages.has(session); }
  slotActive(slotId) { return [...this.stages.values()].some(stage => stage.session.slotId === slotId); }
  remove(session) {
    this.stages.get(session)?.rollback();
    for (const table of ['chat_heads', 'chat_branches', 'chat_nodes']) this.db.prepare(`DELETE FROM ${table} WHERE session=?`).run(session);
  }
}
