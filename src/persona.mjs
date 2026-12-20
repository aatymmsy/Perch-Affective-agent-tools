import '../public/saved-persona.js';
import { Card } from './tavern-codecs.mjs';

export const tavernCardKey = 'meiju-tavern-card-v1';
export const tavernSettingsKey = 'meiju-tavern-settings-v1';
export function tavernUser(slot) {
  const prompts = slot.save?.data?.prompts;
  const name = prompts?.[tavernSettingsKey]?.user ?? prompts?.[tavernCardKey]?.meiju?.user;
  return typeof name === 'string' && name.trim() ? name.trim() : '用户';
}

// Only character-facing fields belong to the persona snapshot. Greeting choices,
// author notes, scripts, linked books and the transcript stay out of this text.
const tavernFields = ['name', 'description', 'personality', 'scenario', 'mes_example', 'system_prompt',
  'post_history_instructions', 'characters', 'roles', 'diary_rules', 'diary_author', 'diary_authors', 'age', 'tags'];
function tavernText(slot, data) {
  const names = { character: data.name || '角色', user: tavernUser(slot) };
  return tavernFields.filter(k => data[k] != null && data[k] !== '' && (!Array.isArray(data[k]) || data[k].length))
    .map(k => k + ': ' + Card.expand(typeof data[k] === 'string' ? data[k] : JSON.stringify(data[k]), names)).join('\n');
}

const fields = ['name', 'description', 'personality', 'scenario', 'creator_notes', 'mes_example', 'first_mes', 'alternate_greetings'];
function cardData(card) {
  const d = card?.data || card;
  return d && typeof d === 'object' && fields.some(k => typeof d[k] === 'string' && d[k].trim()) ? d : null;
}
function cardsFor(slot) {
  return Object.entries(slot.save?.data?.prompts || {}).flatMap(([key, card]) => {
    if (key === tavernSettingsKey) return [];
    const data = cardData(card); return data ? [{ key, data }] : [];
  });
}
export function personaChoices(slot) {
  return cardsFor(slot).map(({ key, data }) => ({ key, name: typeof data.name === 'string' ? data.name : '' }));
}
export function validatePersonaKey(slot, key) {
  if (key != null && (typeof key !== 'string' || (key && !personaChoices(slot).some(c => c.key === key)))) throw new Error('所选人设卡不在此存档中');
}
export function resolvePersona(slot) {
  if (slot.persona?.trim()) return { key: null, source: 'override', reason: '桌面人设覆盖', text: slot.persona.trim() };
  const cards = cardsFor(slot);
  const select = (key, source, reason) => {
    const card = cards.find(c => c.key === key);
    if (!card) return { key, source, reason, text: '', error: `存档当前应使用 ${key}，但导出文件未包含此卡。请在人设设置中手动选择或填写覆盖。` };
    const text = key === tavernCardKey ? tavernText(slot, card.data)
      : fields.filter(k => card.data[k]).map(k => `${k}: ${typeof card.data[k] === 'string' ? card.data[k] : JSON.stringify(card.data[k])}`).join('\n');
    const ages = globalThis.MeijuSavedPersona.personaAges(card.data);
    return { key, source, reason, text, ...(ages ? { ages } : {}) };
  };
  if (slot.personaKey) return select(slot.personaKey, 'manual', '桌面手动选择');
  if (cards.some(card => card.key === tavernCardKey)) return select(tavernCardKey, 'tavern', '酒馆角色卡');
  const picked = globalThis.MeijuSavedPersona.selectedCard(slot.save?.data?.gameData || {});
  // A selected UGC pack must not silently fall back to a built-in character.
  if (picked?.source === 'pack') return select(picked.key, picked.source, picked.reason);
  if (!cards.length) return { key: null, source: 'empty', reason: '尚未设置人设', text: '自然地与用户聊天；尚未指定角色身份，由用户之后提供设定。' };
  if (picked) return select(picked.key, picked.source, picked.reason);
  if (cards.length === 1) return select(cards[0].key, 'single', '存档仅有一张人设卡');
  return { key: null, source: 'unresolved', reason: '存档缺少当前人设状态', text: '', error: '存档有多张人设卡，但缺少可判断当前角色的状态。请在人设设置中手动选择。' };
}
