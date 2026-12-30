import { contentText, contextChars } from './images.mjs';
import { modelHistory, prepareContext, wireHistory } from './context.mjs';
import { prepareTavernTurn } from './tavern-engine.mjs';
import { addChatSceneContext } from './chat-scene.mjs';
import { guideFirstInput, openingTurn, localOpening } from './chat-opening.mjs';
import { replyOutcome } from './reply-outcome.mjs';

// Counts describe the assembled payload, never a provider token estimate.
// Inline preset substitutions which have lost their section boundaries are
// counted with the containing instruction.
function requestParts(messages) {
  const parts = { role:0, world:0, diary:0, summary:0, memory:0, instructions:0, chat:0, images:0 };
  for (const row of messages) {
    const text = contentText(row.content);
    if (Array.isArray(row.content)) parts.images += row.content.filter(p => p.type === 'image_url').length;
    const key = /^【世界书】/.test(text) ? 'world'
      : row.role !== 'system' ? 'chat'
      : /^(本会话人设（固定快照）|【角色资料】|【用户人设】)/.test(text) ? 'role'
      : /^(参考日记|【历史片段】)/.test(text) ? 'diary'
      : /^累计日记摘要/.test(text) ? 'summary'
      : /^可选背景记忆/.test(text) ? 'memory' : 'instructions';
    parts[key] += text.length;
  }
  return parts;
}

// Normal sends and staged edits must use the same opening and privacy rules.
export function chatRequest(store, session, { opening, profile, userPersona, scene, tavern, books,
    history, turnId, diary = false, work = false, permissions, variant, manualFirst }) {
  let prepared;
  if (opening || manualFirst === 'light') {
    // Reread any length-limited segments without adding the full background.
    const plan = opening || { mode:'manual', history:wireHistory(modelHistory(store.messages(session.id))) };
    prepared = openingTurn(store, session, plan, profile, userPersona, scene);
  } else {
    let {messages, stats, tavernRecall} = prepareContext(store, session, {
      diary, work, workTools: !variant, permissions, tavern
    });
    if (!work) messages = addChatSceneContext(store,session,messages,scene,{diary});
    if (variant) {
      const index = messages.findIndex(row => row.role !== 'system');
      messages.splice(index < 0 ? messages.length : index, 0, {
        role:'system', content:'本轮只重新生成当前用户输入对应的普通聊天回复，不调用工具、不执行或重做任何操作。历史工具记录只供理解已经发生的事情；不要声称刚刚重新执行了操作。'
      });
    }
    prepared = { stats, tavernRecall, ...prepareTavernTurn(tavern, {
      messages, profile, stats, books, userPersona, session, history, turnId,
      trigger: variant?.action === 'regenerate' ? 'regenerate' : 'normal'
    }) };
    if (manualFirst) stats.manualOpening = manualFirst;
    if (manualFirst && (tavern?.preset || stats.worldInfo?.count)) {
      const guided = guideFirstInput(prepared.messages);
      if (contextChars(guided) <= session.profile.maxContextChars) prepared.messages = guided;
    }
  }
  prepared.stats.sentChars = contextChars(prepared.messages);
  prepared.stats.parts = requestParts(prepared.messages);
  return prepared;
}

export function chatResult(raw, context, opening, turnId, purpose, variant) {
  const outcome = replyOutcome(raw);
  const usage = { ...raw.usage, turnId, context, purpose, outcome,
    finish: typeof raw.finish === 'string' ? raw.finish.slice(0,64) : null,
    requestChars:context.sentChars, images:context.parts.images,
    ...(variant ? { variantAction:variant.action } : {}) };
  const fallback = opening && outcome !== 'ok' && !raw.message?.tool_calls?.length && !raw.message?.function_call;
  const meta = {
    ...(fallback ? {openingFallback:outcome} : {}),
    ...(opening?.mode === 'diary' && !opening.diary ? {openingNoDiary:true} : {})
  };
  // No provider retry and no fabricated provider message. The UI labels the
  // local conversation starter and the usage retains the true provider result.
  // A short opening is one call. A useful but length-limited fragment can
  // be continued manually. Preserve the wire finish in usage above.
  const result = fallback ? {message:{content:localOpening(opening)}, finish:'stop'}
    : opening && raw.finish === 'length' ? {...raw, finish:'stop'} : raw;
  return { usage, result, meta };
}

export function guardEmptyResult(usage) {
  if (usage.outcome === 'filtered') throw new Error('接口过滤了本次回复，未自动重试');
  if (usage.outcome === 'refusal') throw new Error('模型拒绝了本次请求，未自动重试');
}
