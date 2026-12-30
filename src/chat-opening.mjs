import { Preset } from './tavern-codecs.mjs';
import { planOpening, openingContent } from './opening-core.mjs';
export { localOpening, guideFirstInput } from './opening-core.mjs';
import { addChatSceneContext } from './chat-scene.mjs';
import { contextChars } from './images.mjs';
import '../public/conversation-starter.js';

const starter = globalThis.MeijuConversationStarter;
const heading = '本会话人设（固定快照）：\n';

export function validateOpening(options) {
  if (options.manualOpening !== undefined && (!['light','full'].includes(options.manualOpening) ||
      options.firstSpeak || options.work || options.diary || options.retry || options.variant !== undefined))
    throw new Error('手动开场方式无效');
  if (options.openingMode === undefined) return;
  if (!['diary','instant'].includes(options.openingMode) || options.firstSpeak !== true ||
      options.work || options.diary || options.retry || options.variant !== undefined)
    throw new Error('请选择新会话的开场方式');
}

// First turn means first chat request, even for cards with a canned greeting.
// A regenerated first answer and a retry retain the same reference policy.
export function firstChatTurn(history) {
  return !history.slice(0, -1).some(row => row.role === 'user' && !Number.isInteger(row.tavernFloor));
}

export function isManualFirst(session, history) {
  const [row] = history;
  return history.length === 1 && !session.originId && session.tavernEnd == null &&
    row.role === 'user' && !Number.isInteger(row.tavernFloor) && !starter.isCue(row);
}

// Manual messages remain real, editable user turns. Older desktop sessions
// predate the selector. Only a failed first reply opts those into light mode
// when the user explicitly edits, regenerates or retries the opening.
export function manualFirstMode(store, session, history, recover) {
  if (!isManualFirst(session, history)) return null;
  if (history[0].manualOpening) return history[0].manualOpening;
  if (recover) {
    const first = store.usages(session.id).find(u => u.purpose === 'chat' && u.context?.rawMessages === 1);
    if (first && !first.context.opening && ['refusal','filtered'].includes(first.outcome)) return 'light';
  }
  return 'full';
}

export function selectedOpening(session, history) {
  const [row] = history;
  return history.length === 1 && starter.isCue(row) && row.openingMode && row.openingMode === session.openingPlan?.mode
    ? session.openingPlan : null;
}

// Freeze the selected past material once, so retries and alternate versions
// cannot accidentally draw from a future or replaced save.
export function makeOpening(store, session, mode, scene) {
  const recent = store.db.prepare(`SELECT json_extract(json,'$.openingPlan.diary.excerpt') AS excerpt,
    json_extract(json,'$.openingPlan.idea') AS idea FROM docs
    WHERE kind='session' AND json_extract(json,'$.slotId')=? AND json_extract(json,'$.openingPlan.mode')=?
    ORDER BY rowid DESC LIMIT 2`).all(session.slotId, mode);
  return planOpening(mode === 'diary' ? store.get('slot', session.slotId) : null, mode, scene, recent);
}

// Both greeting buttons and light manual openings use this short background.
// Only a button generates a topic. Manual turns preserve the actual input.
export function openingTurn(store, session, plan, profile, userPersona, scene) {
  const text = session.system.find(row => row.content?.startsWith?.(heading))?.content.slice(heading.length) || '';
  const { mode, diary } = plan, manual = mode === 'manual';
  const { rows, user } = openingContent(text, plan, userPersona, scene);
  const messages = Preset.withUserPersona(addChatSceneContext(store,session,rows,scene), user);
  const extraBody = {...profile.extraBody};
  for (const key of ['tools','tool_choice','parallel_tool_calls','functions','function_call','previous_response_id'])
    delete extraBody[key];
  const size = contextChars(messages);
  return {messages, profile:{...profile,extraBody}, stats:{
    rawMessages:manual ? plan.history.length : 1, sourceChars:size, sentChars:size, historyReasoningChars:0, omittedMessages:0,
    ...(manual ? { manualOpening:'light' } : { opening:{ mode, usedDiary:Boolean(diary) } })
  }};
}
