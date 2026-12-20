import { phoneSlotNumber } from './store.mjs';

import '../public/qiju-places.js';

export const chatScenePlaces = globalThis.MeijuQijuPlaces.places;
const periods = { day: '日景', night: '夜景' };

export function validateChatScene(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== 2 || !Object.hasOwn(value, 'place') || !Object.hasOwn(value, 'period') ||
      typeof value.place !== 'string' || typeof value.period !== 'string' ||
      !Object.hasOwn(chatScenePlaces, value.place) || !Object.hasOwn(periods, value.period))
    throw new Error('场景参数无效，请选择支持的地点和日景或夜景');
  return Object.freeze({ place: value.place, period: value.period });
}

export function addChatSceneContext(store, session, messages, value, { diary = false } = {}) {
  const scene = validateChatScene(value);
  if (!scene || diary) return messages;
  // Session snapshots and client hints cannot authorize another phone slot.
  // Store.get resolves slot aliases; reread it for every model request.
  const slot = store.get('slot', session.slotId);
  if (!slot || phoneSlotNumber(slot) !== 1) return messages;
  const place = chatScenePlaces[scene.place];
  const content = `本轮采用「栖居 · 家园」场景。当前地点为${place.label}，画面光线采用${periods[scene.period]}。${place.detail}。把这些当作本轮的空间背景，延续已有的人物、关系和对话。切换布景不会推进日常时间，也不表示角色做过什么。用户明确描述新的地点或时间时，沿着用户的叙述继续。`;
  const next = messages.slice(), firstHistory = next.findIndex(row => row.role !== 'system');
  next.splice(firstHistory < 0 ? next.length : firstHistory, 0, { role: 'system', content });
  return next;
}
