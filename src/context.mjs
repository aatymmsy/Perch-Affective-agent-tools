import { contentText, contextChars } from './images.mjs';
import { diarySummaryContext } from './diary-summary.mjs';
import { History, prepareHistory } from './tavern-codecs.mjs';
import '../public/sync-engine.js';
import '../public/conversation-starter.js';
const memoryEngine=globalThis.MeijuSyncEngine;

import { STYLE, workInstruction } from './prompt-rules.mjs';
export { STYLE } from './prompt-rules.mjs';
export const isTurn = m => m.role === 'user' && !/^上条回复因输出长度|^这是文件工具/.test(contentText(m.content));
// Only a deliberate new turn following a failed input carries this marker.
// Check the original adjacency so even a run of failures can be skipped
// without dropping imported user floors or any tool receipts.
export function modelHistory(rows) {
  return rows.filter((row, i) => !(row.role === 'user' && !Number.isInteger(row.tavernFloor)
    && rows[i + 1]?.role === 'user' && rows[i + 1].skipFailedInput === true));
}
const clip = (text, n) => text.length > n ? text.slice(0, n) + '…[摘录，可回查]' : text;
function imageText(content) {
  return typeof content === 'string' ? content : (content || []).map(p => p.type === 'text' ? p.text : p.type === 'image_url' ? '[历史图片已保存，可通过history_read查看]' : '').join('\n');
}
// Completed operations keep receipts, not large generated file bodies or private reasoning.
function oldView(messages) {
  return messages.map(m => {
    if (m.role === 'tool') {
      let value; try { value = JSON.parse(m.content); } catch {}
      const receipt = value && !Array.isArray(value) ? Object.fromEntries(['path','offset','length','nextOffset','totalChars','modified','truncated','alreadyRead','bytes','artifactId','backup','code','error','imageAttached'].filter(k => value[k] !== undefined).map(k => [k,value[k]])) : {};
      receipt.excerpt = clip(m.content || '', 600);
      return { role:'tool', tool_call_id:m.tool_call_id, content:JSON.stringify(receipt) };
    }
    const row = { role:m.role, content:m.role==='assistant'?memoryEngine.stripMemory(imageText(m.content)):imageText(m.content) };
    if (m.tool_calls?.length) row.tool_calls = m.tool_calls.map(c => {
      let args;try { args = JSON.parse(c.function.arguments); } catch {}
      // Preserve the exact API tool-call structure, and explicitly mark omitted file payloads.
      if (args && typeof args.content === 'string' && args.content.length > 240) args = {...args,content:'[历史写入正文已保存在原文件及聊天记录，按需回查]'};
      return {...c,function:{...c.function,arguments:args?JSON.stringify(args):c.function.arguments}};
    });
    if (m.refusal) row.refusal = m.refusal;
    return row;
  });
}
export function wireHistory(visible) {
  return visible.map(({ tavernFloor, tavernReprise, timestamp, skipFailedInput, resendReferences, manualOpening, memoryPolicy, openingMode, openingFallback, openingNoDiary, ...row }) => {
    // The opening is an action, not a new instruction or a claim by the user.
    if (openingMode && row.role === 'user' && globalThis.MeijuConversationStarter.modeOf(row.content) === openingMode)
      return { role: 'user', content: '（会话开始，由角色先开口。）' };
    return row;
  });
}

export function prepareContext(store, session, { diary = false, permissions, work = false, workTools = true, tavern } = {}) {
  const stored = modelHistory(store.messages(session.id));
  // Replayed rows are already covered by the imported summaries. Editing or
  // regenerating clears that flag, making the new version diary material.
  const visible = diary ? stored.filter(row => !row.tavernReprise) : stored;
  const raw = wireHistory(visible);
  const boundary = raw.findLastIndex(isTurn), active = boundary < 0 ? raw : raw.slice(boundary);
  const earlier = boundary < 0 ? [] : raw.slice(0,boundary), groups = [];
  const stats = { sourceChars: contextChars([...session.system, ...raw]), rawMessages: raw.length,
    historyReasoningChars: earlier.reduce((n, m) => n + (typeof m.reasoning_content === 'string' ? m.reasoning_content.length : 0)
      + (typeof m.reasoning === 'string' ? m.reasoning.length : 0), 0) };
  const system = contextSystem(store, session, { diary, permissions, work, workTools });
  if (tavern?.archive && !work && !diary) {
    // The mobile window and recall engine replace the generic desktop excerpts
    // here. Keep floor numbers in the search index only, never in API messages.
    const rows = visible.map((row,i) => ({...raw[i],tavernFloor:row.tavernFloor})).filter(row => row.role === 'assistant' ? !row.tool_calls?.length :
      row.role === 'user' && !/^这是文件工具/.test(contentText(row.content)));
    const turns = oldView(rows);
    if (Array.isArray(rows.at(-1)?.content) && rows.at(-1).role === 'user') turns.at(-1).content = rows.at(-1).content;
    const indexed = turns.map((row, i) => ({ ...row, tavernFloor: rows[i].tavernFloor }));
    const historyDisabled = tavern.preset?.prompts?.some(p => p.identifier === 'chatHistory' && p.enabled === false);
    const { messages, report } = prepareHistory(tavern.archive, [...system, ...turns], indexed, session.tavernEnd, { historyDisabled });
    return { messages, tavernRecall: report, stats: { ...stats, sentChars: contextChars(messages),
      historyBudget: History.limits.chars, omittedMessages: raw.length - report.turns } };
  }
  for (let i=0;i<earlier.length;i++) { if (!groups.length || isTurn(earlier[i])) groups.push({start:i,raw:[]}); groups.at(-1).raw.push(earlier[i]); }
  const budget = session.profile.historyChars || 12000;
  let omitted = Math.min(session.contextCut || 0, earlier.length);
  const pending = groups.filter(g=>g.start>=omitted).map(g=>({...g,view:oldView(g.raw)}));
  let used = contextChars(active)+pending.reduce((n,g)=>n+contextChars(g.view),0);
  // Compact in blocks, leaving headroom so the prefix stays stable for subsequent turns.
  if(used>budget)while(pending.length&&used>budget*.65){const group=pending.shift();used-=contextChars(group.view);omitted=group.start+group.raw.length;}
  const kept=pending.flatMap(g=>g.view);
  // A single oversized turn can be compacted away in full. An empty follow-up
  // still needs the end of the last reply, which the prefix excerpts omit.
  const previous = earlier.at(-1);
  if (!kept.length && !diary && !work && active[0]?.content === '' &&
      previous?.role === 'assistant' && !previous.tool_calls?.length) {
    const [reply] = oldView([previous]);
    const limit = Math.max(0, budget - contextChars(active) - contextChars([{role:'assistant',content:''}]));
    if (limit && reply.content) kept.push({ role: 'assistant', content: reply.content.slice(-limit) });
  }
  const excerpts=[];
  if (omitted) {
    const old=raw.slice(0,omitted);
    // Diary generation gets broader, bounded chronological excerpts of the whole session.
    const selected=old.map((m,i)=>({m,i})).filter(({m})=>m.role==='user'||m.role==='assistant'&&!m.tool_calls?.length);
    const limit=diary?6000:1800, per=Math.max(16,Math.min(320,Math.floor(limit/Math.max(1,selected.length))-30));
    let remaining=limit;
    for(const {m,i} of selected){const line=`#${i} ${m.role}: ${clip(imageText(m.content),per)}`;if(line.length>remaining)break;excerpts.push(line);remaining-=line.length;}
  }
  if (omitted) system.push({role:'system',content:`较早聊天的原文摘录（消息0–${omitted-1}，并非完整总结；原始记录可用history_read回查）：\n${excerpts.join('\n')}`});
  const messages=[...system,...kept,...active];
  return {messages,stats:{...stats,sentChars:contextChars(messages),historyBudget:budget,omittedMessages:omitted}};
}

function contextSystem(store, session, { diary, permissions, work, workTools }) {
  // New snapshots put reusable instructions before changing reference material.
  // Legacy snapshots retain their exact ordering until the user starts a new session.
  let system=session.promptVersion === 2 ? [...session.system] : [...session.system,{role:'system',content:STYLE}];
  if (work && !diary) {
    // Change only this outgoing request; keep legacy snapshots and ordinary
    // role-play intact. Earlier STYLE revisions share this distinctive prefix.
    system = system.filter(m => m.role !== 'system' || typeof m.content !== 'string' || !m.content.startsWith('工具操作完成后，仍以当前人设原有的口吻与用户交谈') &&
      m.content !== memoryEngine.MEMORY_INSTRUCTION && !m.content.startsWith('只在本轮出现值得长期记住、已经明确的事件'));
    system.push({ role: 'system', content: workInstruction(workTools) });
  }
  if (permissions && permissions !== session.profile.permissions) system.push({role:'system',content:`当前工具权限已由用户切换为：${{ask:'操作前询问；写入文件、读取工作目录外文件、执行任何命令均需等待用户逐次批准',full:'完全访问；可在当前Windows账户权限内使用文件和命令工具',workspace:'仅工作目录内读写；禁止目录外访问及命令工具'}[permissions]}。旧快照中的权限说明以此为准；以工具实际返回为准，不得绕过用户拒绝的操作。`});
  if(!diary && !work && session.promptVersion !== 2)system.push({role:'system',content:memoryEngine.MEMORY_INSTRUCTION});
  if (!diary) {
    const summary = diarySummaryContext(store, session.slotId);
    if (summary) system.push({ role: 'system', content: summary });
  }
  return system;
}
