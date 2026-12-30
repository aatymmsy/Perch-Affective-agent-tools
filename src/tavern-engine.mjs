import { randomUUID } from 'node:crypto';
import { chatPersona, roleImageKey, slotRoleKey } from './user-persona.mjs';
import { Card, Preset } from './tavern-codecs.mjs';
import { getTavern } from './tavern-store.mjs';
import { resolvePersona, tavernCardKey } from './persona.mjs';
import { SYSTEM } from './prompts.mjs';
import { STYLE } from './prompt-rules.mjs';
import { parseWorldInfo } from './world-info.mjs';
import { withWorldInfo, worldInfoBooks, snapshotFields } from './world-info-library.mjs';
import { contextChars } from './images.mjs';

const heading = '本会话人设（固定快照）：\n';
const lastArchives = new WeakMap();

// SQLite returns fresh JSON each time. Reuse one verified immutable archive
// per store so the mobile recall engine can keep its WeakMap search index.
function reuseArchive(store, current) {
  if (!current.archive) return current;
  if (!lastArchives.has(store)) {
    lastArchives.set(store, null);
    store.subscribe(change => {
      if (change.kind === 'close' || (change.kind === 'slot' && change.id === lastArchives.get(store)?.slot))
        lastArchives.set(store, null);
    });
  }
  const cached = lastArchives.get(store);
  if (cached?.slot === current.slot && cached.identity === current.identity)
    return { ...current, archive: cached.archive };
  lastArchives.set(store, { slot: current.slot, identity: current.identity, archive: current.archive });
  return current;
}

// The preset selection is live. Card and transcript identity belong to the
// session, so replacing a slot must not change the speaker in an old chat.
export function activeTavern(store, session) {
  const slot = store.get('slot', session.slotId);
  if (!slot?.save?.data) return null;
  const current = getTavern(store, slot);
  const cardSession = session.personaKey === tavernCardKey;
  if (cardSession && current.data && session.tavernIdentity === current.identity) return reuseArchive(store, current);
  // A text override owns its prose. Only borrow books from the same card.
  // Legacy sessions predate the identity stamp, so require an unchanged
  // override snapshot and no subsequent import into this slot.
  if (session.personaSource === 'override' && current.data) {
    const same = session.localBookIdentity !== undefined
      ? session.localBookIdentity === current.identity
      : !!slot.persona?.trim() && snapshotPersona(session).description === slot.persona.trim()
        && !(slot.importedAt > session.createdAt);
    if (same) return { preset:current.preset, user:current.user, bookData:current.data,
        books:current.books, withBook:current.withBook };
  }
  // A replaced card must not bring its names, books or transcript into the old session.
  return current.preset ? { preset: current.preset, user: cardSession ? '用户' : current.user } : null;
}

function cardBooks({ data, bookData, books, withBook }, names) {
  const card = bookData || data;
  if (!card) return [];
  const sources = [withBook !== false && card.character_book, ...(books || [])];
  return sources.flatMap((source, i) => {
    if (!source?.entries) return [];
    try {
      const pairs = Object.entries(source.entries);
      const fit = pairs.filter(([, e]) => typeof e?.content === 'string' && e.content.length <= 40000);
      if (!fit.length) return [];
      const original = pairs.length === fit.length ? source : { ...source, entries: Object.fromEntries(fit) };
      const book = parseWorldInfo(original, source.name || card.name);
      for (const entry of book.entries) {
        entry.originalBookText = entry.content;
        entry.content = Card.expand(entry.content, names);
        for (const key of ['key', 'keysecondary']) entry[key] = entry[key].map(s => Card.expand(s, names));
      }
      return [{ ...book, id: 'tavern-book-' + i, enabled: true }];
    } catch {
      // One malformed optional book should not prevent chatting with the card.
      return [];
    }
  });
}

function sectionsFor(data, names) {
  if (!data) return { system_prompt: '', post_history_instructions: '' };
  const description = [data.description, ...[data.characters, data.roles].filter(Boolean).map(v => JSON.stringify(v))];
  return {
    charDescription: Card.expand(description.filter(Boolean).join('\n'), names),
    charPersonality: Card.expand(data.personality, names),
    scenario: Card.expand(data.scenario, names),
    dialogueExamples: Card.expand(data.mes_example, names),
    system_prompt: Card.expand(data.system_prompt, names),
    post_history_instructions: Card.expand(data.post_history_instructions, names)
  };
}

function samplingProfile(profile, options) {
  // Apply the mobile codec's allowlist only to this request. Keep the session
  // model, server address and work token ceiling independent of the preset.
  const extraBody = { ...profile.extraBody };
  const result = { ...profile, extraBody };
  for (const key of ['tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call', 'previous_response_id']) delete extraBody[key];
  if (options.temperature !== undefined) result.temperature = options.temperature;
  if (options.max_tokens !== undefined) {
    delete extraBody.max_tokens;
    delete extraBody.max_completion_tokens;
    result.maxTokens = options.max_tokens;
  }
  for (const key of ['top_p', 'frequency_penalty', 'presence_penalty']) {
    if (options[key] !== undefined) extraBody[key] = options[key];
  }
  return result;
}

function snapshotPersona(session) {
  const text = session.system?.find(row => row.content?.startsWith?.(heading))?.content.slice(heading.length) || '';
  const name = text.match(/^(?:name:\s*|#\s+)([^\n]+)/m)?.[1]?.trim();
  return { name, description: text };
}

function chatInstructions(row, card) {
  if (row.role !== 'system' || typeof row.content !== 'string') return true;
  const text = row.content;
  return text !== SYSTEM && text !== STYLE && !text.startsWith('可选工具运行环境（不属于角色设定）') &&
    !text.startsWith('当前工具权限已由用户切换为') && !(card && text.startsWith(heading));
}

export function prepareTavernTurn(tavern, { messages, profile, stats, books, session, history, turnId,
  trigger = 'normal', temporary = false, persona, userPersona }) {
  const matching = { session, history, turnId, trigger };
  // Both desktop chat modes keep a blank turn for retry and regeneration.
  // Only the current request gets the continuation instruction.
  const continued = history.at(-1)?.role === 'user' && history.at(-1).content === '';
  if (continued) {
    if (trigger === 'normal') matching.trigger = 'continue';
    const first = messages.findIndex(row => row.role !== 'system');
    messages.splice(first < 0 ? messages.length : first, 0, {
      role: 'system', content: '本轮用户提交了空输入，没有新增发言。请接着上一段交流自然继续回应，不要重新开场或代替用户发言。'
    });
  }
  if (tavern?.bookData) {
    // Preserve the override's scan fields, including personality and scenario.
    const fields = persona || snapshotFields(session);
    const character = fields.name || tavern.bookData.name;
    matching.persona = { ...fields, name: character };
    if (!tavern.preset) books = [...cardBooks(tavern, {character, user:tavern.user}), ...books];
  }
  if (!tavern || tavern.bookData && !tavern.preset) return { messages: withWorldInfo(messages, stats, books, matching, rows => Preset.withUserPersona(rows, userPersona)),
    profile: continued ? samplingProfile(profile, {}) : profile, continued };
  const { data, preset } = tavern;
  persona = data || persona || snapshotPersona(session);
  const names = { character: persona.name || tavern.bookData?.name || '角色', user: tavern.user?.trim() || '用户' };
  const sections = sectionsFor(data, names);
  // Let the preset position {{persona}} or its personaDescription marker.
  // Substitute the actual text afterwards so user input stays literal.
  if (userPersona?.description) sections.personaDescription = randomUUID();
  if (!temporary) {
    // The card is rendered at its preset markers below, never a second time
    // as a flattened snapshot. Preserve diary, scene and recall references.
    messages = messages.filter(row => chatInstructions(row, data));
    messages.unshift({ role: 'system', content: '请扮演本次人设中设定的人物。延续当前对话，不代替用户作答。' });
  }
  if (data) {
    messages[0] = { role: 'system', content: '当前角色为' + names.character + '，用户称呼为' + names.user + '。\n' + messages[0].content };
    matching.persona = { ...data, characterKey: data.characterKey ?? data.id ?? tavernCardKey,
      creatorNotes: data.creatorNotes ?? data.creator_notes, depthPrompt: data.depthPrompt ?? data.extensions?.depth_prompt?.prompt,
      description: sections.charDescription, personality: sections.charPersonality, scenario: sections.scenario };
    matching.personaIndex = 0;
    if (!temporary && trigger === 'regenerate' && !history.length && !messages.some(row => row.role === 'user')) {
      messages.push({ role: 'user', content: '请以角色身份自然开场，直接输出一段开场白。' });
    }
  }
  let options;
  const rendered = withWorldInfo(messages, stats, [...cardBooks(tavern, names), ...books], matching, matched => {
    const prepared = Preset.apply(preset, matched, { ...names, persona, sections, trigger: matching.trigger });
    options = prepared.options;
    const rows = prepared.messages;
    const depth = data?.extensions?.depth_prompt;
    if (typeof depth?.prompt === 'string' && depth.prompt.trim()) {
      const role = ['assistant', 'user', 'system'].includes(depth.role) ? depth.role : 'system';
      const indices = rows.flatMap((row, i) => row.role === 'system' ? [] : [i]);
      const count = Math.max(0, Math.floor(Number(depth.depth ?? 4)) || 0);
      const index = count ? indices.at(-Math.min(indices.length, count)) ?? rows.length : rows.length;
      rows.splice(index, 0, { role, content: Card.expand(depth.prompt, names) });
    }
    return Preset.withUserPersona(rows, userPersona, sections.personaDescription);
  });
  return { messages: rendered, profile: samplingProfile(profile, options) };
}

export function prepareTavernTemporary(store, { slot, body, history, profile, messages }) {
  const current = getTavern(store, slot);
  const backup = body.backup;
  const selected = !backup && (body.useCurrentPersona === true || body.persona === undefined) && resolvePersona(slot);
  const useCurrent = selected?.key === tavernCardKey && (body.persona === undefined || body.persona === selected.text);
  const data = backup?.tavernCard ? Card.parse(backup.tavernCard).data : useCurrent ? current.data : null;
  const same = selected && (body.persona === undefined || body.persona === selected.text);
  const userPersona = chatPersona(store, same ? slotRoleKey(slot, selected) : roleImageKey(data || backup?.profile || body.persona));
  const override = same && selected?.source === 'override' && current.data;
  if (!data && !current.preset && !override) {
    const rows = Preset.withUserPersona(messages, userPersona);
    if (contextChars(rows) > profile.maxContextChars) throw new Error('临时聊天超过上下文上限');
    return { messages: rows, profile };
  }
  // Temporary imports can use their embedded book and the selected preset.
  // A separate temporary import never borrows the current slot’s extra books or history.
  const meta = backup?.meiju;
  const tavern = { data, preset: current.preset, user: typeof meta?.user === 'string' ? meta.user : current.user,
    withBook: useCurrent || override ? current.withBook : meta?.withBook !== false,
    ...(override ? {bookData:current.data, books:current.books} : {}) };
  if (data) {
    const instructions = messages[0].content.split('\n\n', 1)[0];
    messages = [{ role: 'system', content: instructions }, ...messages.slice(1)];
  }
  const turnId = history.length + ':' + history.at(-1)?.content;
  const session = { profile, system: [] };
  const result = prepareTavernTurn(tavern, {
    messages, profile, history, session, turnId, stats: {}, temporary: true, userPersona, books: data || override ? worldInfoBooks(store) : [],
    persona: backup?.profile || { description: body.persona ?? resolvePersona(slot).text },
    trigger: body.trigger === 'regenerate' ? 'regenerate' : 'normal'
  });
  if (contextChars(result.messages) > profile.maxContextChars) throw new Error('临时聊天超过上下文上限');
  return result;
}
