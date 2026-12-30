/* Local Chat Completion preset codec. No storage, network or script execution. */
(function () {
  'use strict';
  if (window.MeijuTavernPreset) return;
  const markers = new Map([
    ['worldInfoBefore', '世界书 · 角色前'], ['personaDescription', '用户设定'],
    ['charDescription', '角色描述'], ['charPersonality', '角色性格'], ['scenario', '情景'],
    ['worldInfoAfter', '世界书 · 角色后'], ['dialogueExamples', '示例对话'], ['chatHistory', '聊天记录']
  ]);
  const roles = new Set(['system', 'user', 'assistant']);
  const text = value => typeof value === 'string' ? value : '';
  const obj = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const list = value => Array.isArray(value) ? value : [];
  const enabled = value => value !== false && value !== 0 && value !== 'false';
  function numeric(value) {
    return typeof value === 'number' || text(value).trim() ? Number(value) : NaN;
  }
  function integer(value, fallback) {
    const n = numeric(value);
    return Number.isSafeInteger(n) ? n : fallback;
  }

  // Never copy arbitrary keys from a preset into the app's model request.
  function samplingFrom(data) {
    const result = {};
    const omitted = new Set(list(data.extensions?.tauritavern?.omit_params));
    for (const [key, min, max] of [
      ['temperature', 0, 2], ['top_p', 0, 1], ['frequency_penalty', -2, 2],
      ['presence_penalty', -2, 2], ['max_tokens', 1, 131072]
    ]) {
      if (omitted.has(key) || (key === 'max_tokens' && omitted.has('openai_max_tokens'))) continue;
      const n = numeric(key === 'max_tokens' ? data.openai_max_tokens ?? data.max_tokens : data[key]);
      if (n >= min && n <= max && (key !== 'max_tokens' || Number.isInteger(n))) result[key] = n;
    }
    return result;
  }

  function orderedPrompts(data) {
    const defs = new Map();
    for (const prompt of list(data.prompts)) {
      const id = text(prompt?.identifier).trim();
      if (id && !defs.has(id)) defs.set(id, prompt);
    }
    // Full presets have several order lists. Prompt Manager exports have a flat order.
    const order = list(data.prompt_order).filter(obj);
    const groups = order.filter(row => Array.isArray(row.order));
    const group = groups.find(row => String(row.character_id) === '100001')
      || groups.find(row => String(row.character_id) === '100000') || groups[0];
    const refs = group ? group.order : order.length ? order : [...defs.values()];
    const result = [];
    const seen = new Set();
    for (const ref of refs) {
      const id = text(ref?.identifier).trim();
      if (!id || seen.has(id)) continue;
      const def = defs.get(id) || {};
      const marker = markers.has(id);
      if (!marker && (def.marker || typeof def.content !== 'string')) continue;
      seen.add(id);
      const position = integer(def.injection_position, 0);
      const prompt = {
        identifier: id, name: text(def.name).trim() || markers.get(id) || id,
        role: roles.has(def.role) ? def.role : 'system',
        content: marker ? '' : text(def.content),
        marker, enabled: enabled(ref.enabled ?? def.enabled),
        forbid_overrides: def.forbid_overrides === true,
        injection_position: position === 1 || position === 2 ? position : 0,
        injection_depth: Math.max(0, integer(def.injection_depth, 4)),
        injection_order: integer(def.injection_order, 100),
        injection_trigger: list(def.injection_trigger).filter(value => typeof value === 'string')
      };
      if (position === 2) {
        prompt.attach_role = roles.has(def.attach_role) ? def.attach_role : prompt.role;
        prompt.attach_index = integer(def.attach_index, 1) || 1;
        prompt.attach_side = def.attach_side === 'start' ? 'start' : 'end';
      }
      result.push(prompt);
    }
    return result;
  }

  function parse(raw, filename = '') {
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw.replace(/^\uFEFF/, '')); }
      catch { throw new Error('预设文件不是有效的 JSON'); }
    }
    if (Array.isArray(raw)) raw={prompts:raw};
    const source = obj(raw?.preset) ? raw.preset : obj(raw?.data) && raw.data.prompts ? raw.data : raw;
    const data = obj(source) ? {...(obj(source.sampling) ? source.sampling : {}), ...source} : source;
    if (obj(data?.prompts)) data.prompts = Object.entries(data.prompts).map(([key,p]) =>
      typeof p==='string' ? {identifier:key,content:p} : {identifier:key,...p});
    if (Array.isArray(data?.prompts)) data.prompts = data.prompts.map((p,i) =>
      obj(p) && !p.identifier && typeof p.content==='string' ? {...p, identifier:text(p.id)||'imported-'+i} : p);
    if (!obj(data) || raw.gameData || raw.entries || /^chara_card_/i.test(text(raw.spec))) {
      throw new Error('请选择酒馆的聊天补全预设 JSON');
    }
    const prompts = orderedPrompts(data);
    const sampling = samplingFrom(data);
    if (!prompts.length && !Object.keys(sampling).length) {
      throw new Error('未找到聊天补全提示词或可用的采样参数');
    }
    const file = text(filename).split(/[\\/]/).pop().replace(/\.json$/i, '').trim();
    return { name: text(data.name).trim() || text(raw.name).trim() || file || '酒馆预设', prompts, sampling };
  }

  const isWorld = row => text(row.content).startsWith('【世界书】\n');
  function splitMessages(messages) {
    const core = [], worldInfoBefore = [], worldInfoAfter = [];
    let index = 0;
    for (const row of messages) {
      if (isWorld(row)) (core.length ? worldInfoAfter : worldInfoBefore).push(row);
      else if (row.role === 'system') core.push(row);
      else break;
      index++;
    }
    return { core, worldInfoBefore, worldInfoAfter, chatHistory: messages.slice(index) };
  }

  // Expand text once. User messages and expansion values never become executable macros.
  function makeExpander(context, card, history, referenced) {
    const sections = context.sections || {};
    const turns = history.filter(row => !isWorld(row) && ['user', 'assistant'].includes(row.role)).reverse();
    const last = role => text(turns.find(row => !role || row.role === role)?.content);
    const char = text(context.character) || text(card.name) || '角色';
    const user = text(context.user) || '用户';
    const description = text(sections.charDescription) || text(card.description);
    const personality = text(sections.charPersonality) || text(card.personality);
    const scenario = text(sections.scenario) || text(card.scenario);
    const examples = text(sections.dialogueExamples) || text(card.mes_example);
    const now = new Date();
    const inlineSections = new Map([
      ['chardescription', 'charDescription'], ['description', 'charDescription'],
      ['charpersonality', 'charPersonality'], ['personality', 'charPersonality'],
      ['charscenario', 'scenario'], ['scenario', 'scenario'],
      ['mesexamples', 'dialogueExamples'], ['mesexamplesraw', 'dialogueExamples'],
      ['persona', 'personaDescription']
    ]);
    const values = new Map(Object.entries({
      char, character: char, charifnotgroup: char, group: char, groupnotmuted: char, user, notchar: user,
      description, chardescription: description, personality, charpersonality: personality,
      scenario, charscenario: scenario, mesexamples: examples, mesexamplesraw: examples,
      persona: text(sections.personaDescription),
      charprompt: text(sections.system_prompt ?? card.system_prompt),
      charinstruction: text(sections.post_history_instructions ?? card.post_history_instructions),
      chardepthprompt: text(card.extensions?.depth_prompt?.prompt),
      greeting: text(card.first_mes), charfirstmessage: text(card.first_mes),
      lastmessage: last(), lastusermessage: last('user'), lastcharmessage: last('assistant'),
      newline: '\n', space: ' ', ismobile: 'true',
      date: now.toLocaleDateString(), time: now.toLocaleTimeString(),
      isodate: [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-'),
      isotime: [now.getHours(), now.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
    }));
    // Bound amplification from repeated references to long messages or fields, independent of file size.
    let expansionLeft = 1024 * 1024;
    return (value, original = '') => text(value)
      .replace(/\{\{\s*\/\/[^{}]*\}\}/g, '')
      .replace(/\{\{\s*roll(?:::|:|\s)\s*(?:(\d{0,3})d)?(\d{1,7})\s*([+-]\d+)?\s*\}\}/gi, (token, n, faces, offset) => {
        const count = Number(n || 1), sides = Number(faces);
        if (!count || count > 100 || !sides) return token;
        let result = Number(offset || 0);
        for (let i = 0; i < count; i++) result += Math.floor(Math.random()*sides) + 1;
        return String(result);
      })
      .split(/\{\{\s*trim\s*\}\}/gi)
      .map((part, i, parts) => {
        if (i) part = part.trimStart();
        return i < parts.length - 1 ? part.trimEnd() : part;
      }).join('')
      .replace(/\{\{\s*(\w+)\s*\}\}/g, (literal, key) => {
        key = key.toLowerCase();
        const replacement = key === 'original' ? original : values.get(key);
        if (replacement === undefined) return literal;
        if (replacement && inlineSections.has(key)) referenced.add(inlineSections.get(key));
        expansionLeft -= Math.max(0, replacement.length - literal.length);
        if (expansionLeft < 0) throw new Error('预设宏展开过长，请检查是否反复引用长文本');
        return replacement;
      });
  }

  function inject(history, injections) {
    const rows = history.slice();
    const chat = [];
    rows.forEach((row, i) => { if (!isWorld(row) && ['user', 'assistant'].includes(row.role)) chat.push(i); });
    const byPosition = new Map();
    for (const { prompt, messages } of injections) {
      if (prompt.injection_position === 2) {
        // TauriTavern attach_index counts from the beginning for +N and the end for -N.
        const matches = rows.flatMap((row, i) => !isWorld(row) && row.role === prompt.attach_role ? [i] : []);
        if (!matches.length) continue;
        const n = prompt.attach_index;
        const index = matches[n > 0 ? Math.min(n, matches.length) - 1 : Math.max(matches.length + n, 0)];
        const target = rows[index];
        if (typeof target.content !== 'string') continue;
        const parts = [target.content, messages.map(row => row.content).join('\n\n')];
        if (prompt.attach_side === 'start') parts.reverse();
        rows[index] = { ...target, content: parts.filter(Boolean).join('\n\n') };
      } else {
        const depth = prompt.injection_depth;
        const index = depth ? chat[Math.max(0, chat.length - depth)] ?? 0 : rows.length;
        if (!byPosition.has(index)) byPosition.set(index, []);
        byPosition.get(index).push({ order: prompt.injection_order, messages });
      }
    }
    if (!byPosition.size) return rows;
    return [...rows, null].flatMap((row, i) => {
      const inserted = (byPosition.get(i) || []).sort((a, b) => a.order - b.order).flatMap(entry => entry.messages);
      return row ? [...inserted, row] : inserted;
    });
  }

  function apply(preset, messages, context = {}) {
    const data = context.persona?.data ?? context.persona;
    const card = obj(data) ? data : { description: text(data) };
    const sections = context.sections || {};
    const source = splitMessages(messages);
    const referenced = new Set();
    const expand = makeExpander(context, card, source.chatHistory, referenced);
    const prompts = list(preset?.prompts);
    const active = p => enabled(p.enabled) && (!p.injection_trigger?.length
      || p.injection_trigger.includes(context.trigger || 'normal'));
    const existing = new Set(prompts.map(p => p.identifier));
    const overrides = new Map([
      ['main', text(sections.system_prompt ?? card.system_prompt)],
      ['jailbreak', text(sections.post_history_instructions ?? card.post_history_instructions)]
    ]);
    function sectionRows(id, role = 'system') {
      const section = sections[id];
      if (section == null) return source[id] || [];
      if (Array.isArray(section)) return section.filter(row => roles.has(row?.role) && text(row.content).trim())
        .map(row => ({ role: row.role, content: expand(row.content) }));
      return text(section).trim() ? [{ role, content: expand(section) }] : [];
    }
    const injections = [], relative = [];
    let history = source.chatHistory;
    for (const prompt of prompts) {
      const id = prompt.identifier;
      if (id === 'chatHistory') {
        // A disabled history marker suppresses old turns but never drops this turn's input.
        if (!active(prompt)) history = history.filter(row => !isWorld(row)).slice(-1);
        relative.push({ id });
        continue;
      }
      if (!active(prompt)) continue;
      let rows;
      if (markers.has(id)) rows = sectionRows(id, prompt.role);
      else {
        const override = !prompt.forbid_overrides && overrides.get(id);
        const content = override && override.trim()
          ? expand(override, /\{\{\s*original\s*\}\}/i.test(override) ? expand(prompt.content) : '')
          : expand(prompt.content);
        rows = content.trim() ? [{ role: roles.has(prompt.role) ? prompt.role : 'system', content }] : [];
      }
      if (prompt.injection_position) injections.push({ prompt, messages: rows });
      else relative.push({ id, rows });
    }
    if (!existing.has('chatHistory')) relative.push({ id: 'chatHistory' });
    const result = [];
    const addOverride = id => {
      if (!existing.has(id) && overrides.get(id).trim()) result.push({ role: 'system', content: expand(overrides.get(id)) });
    };
    addOverride('main');
    // A merged Meiju system message contains identity rules and long-term memory.
    // It is never discarded, even when individual Tavern markers are disabled.
    let coreAdded = false;
    for (const { id, rows } of relative) {
      if (!coreAdded && markers.has(id) && id !== 'worldInfoBefore') {
        if (!existing.has('worldInfoBefore')) result.push(...sectionRows('worldInfoBefore'));
        result.push(...source.core);
        coreAdded = true;
      }
      if (id === 'chatHistory') {
        for (const key of markers.keys()) {
          // A preset can inline {{charDescription}} etc. instead of a separate marker.
          if (!existing.has(key) && !referenced.has(key) && key !== 'worldInfoBefore' && key !== 'chatHistory') {
            result.push(...sectionRows(key));
          }
        }
        result.push(...inject(history, injections));
      } else result.push(...rows);
    }
    addOverride('jailbreak');
    return { messages: result, options: samplingFrom(preset?.sampling || {}) };
  }

  // Normalize editor drafts identically on both devices. Only the supported
  // prompt fields and sampling controls can enter the preset library or LAN.
  function normalize(draft) {
    if (!obj(draft) || !text(draft.name).trim()) throw new Error('请填写预设名称');
    if (!obj(draft.sampling)) return parse(draft);
    const name = draft.name.trim();
    if (Array.isArray(draft.prompts) && !draft.prompts.length && !Object.keys(draft.sampling).length)
      return { name, prompts: [], sampling: {} };
    return parse({ ...draft.sampling, name, prompts: draft.prompts });
  }
  // Match the actual character, independent of slot numbers, user aliases,
  // preset changes and the selected greeting. A name alone is not an ID.
  function roleSource(input) {
    const clean = value => typeof value === 'string' ? value.replace(/\r\n?/g,'\n').trim().normalize('NFC')
      : Array.isArray(value) ? value.map(clean)
      : obj(value) ? Object.fromEntries(Object.keys(value).sort().map(k => [k, clean(value[k])])) : value;
    if (typeof input === 'string') return input.trim() ? ['text', clean(input)] : null;
    const data = input?.data || input;
    if (!obj(data)) return null;
    const fields = ['name','description','personality','scenario','characters','roles','mes_example','system_prompt'];
    const values = fields.map(k => clean(data[k]) || '');
    return values.some(Boolean) ? ['card', ...values] : null;
  }

  // Add the reference to the outgoing context only, once per stateless request.
  // Keep it outside history trimming, world-book matching and continuation logic.
  function withUserPersona(rows, userPersona, marker) {
    if (!userPersona) return rows;
    const { description, image, roleImage } = userPersona;
    const context = rows.slice();
    // Preserve the first system prompt for the phone's normal persona rules.
    const beforeHistory = row => {
      const first = context.findIndex(item => item.role !== 'system');
      context.splice(first < 0 ? context.length : first, 0, row);
    };
    if (description) {
      const text = '【用户人设】以下是与你对话的用户的设定，请勿当作你自己的身份或代替用户发言。\n' + description;
      let rendered = false;
      if (marker) {
        for (const [i, row] of context.entries()) {
          if (typeof row.content !== 'string' || !row.content.includes(marker)) continue;
          context[i] = { ...row, content: row.content.replaceAll(marker, () => text) };
          rendered = true;
        }
      }
      if (!rendered) beforeHistory({ role: 'system', content: text });
    }
    if (roleImage || image) {
      const content = [];
      for (const [url, label] of [[roleImage,'角色参考图，展示你扮演的角色'], [image,'用户人设参考图，展示与你对话的用户']]) {
        if (!url) continue;
        content.push({type:'text', text:'【' + label + '】下一张图仅供外貌参考，无需单独描述或回复。'},
          {type:'image_url',image_url:{url,detail:'auto'}});
      }
      beforeHistory({role:'user',content});
    }
    return context;
  }
  window.MeijuTavernPreset = { parse, apply, normalize, withUserPersona, roleSource };
})();
