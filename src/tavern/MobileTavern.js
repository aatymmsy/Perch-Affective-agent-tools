/* Mobile only. Store cards with the native slot. Presets are a separate, local library. */
(function () {
  'use strict';
  if (window.MeijuMobileTavern) return;
  const CARD = 'meiju-tavern-card-v1', SETTINGS = 'meiju-tavern-settings-v1';
  const codec = window.MeijuTavernCard;
  const basePrompt = '请扮演本次角色卡中设定的人物。延续当前对话，不代替用户作答。';
  const activeSlot = () => Number(window.saveSlotManager?.getCurrentSlotId?.());
  let active = null;
  const selection = 'meiju_mobile_active_preset_v1';
  function remember(presetId) { localStorage.setItem(selection, presetId || ''); }
  async function selectedEntry() {
    const key = localStorage.getItem(selection);
    if (!key) return null;
    const row = await library('get', key);
    if (!row) throw new Error('手机启用的预设不存在，请重新选择');
    return row;
  }
  async function useSyncedPreset(preset) {
    let key = '';
    if (preset) {
      const serialized = JSON.stringify(preset);
      const rows = await library('list');
      const existing = rows.find(row => JSON.stringify(row.preset) === serialized);
      key = existing?.id || window.MeijuMobileTavernUI.kit.newId();
      if (!existing) await library('save', key, preset);
    }
    remember(key);
    if (active) Object.assign(active, {presetId:key, preset});
  }

  function transact(db, store, mode, run) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      tx.onabort = tx.onerror = () => reject(tx.error || new Error('本机存储操作失败'));
      const request = run(tx.objectStore(store));
      tx.oncomplete = () => resolve(request?.result);
    });
  }
  // Same key and record format as LanSync. Never fall back to a different slot.
  async function prompt(slot, name, value) {
    const ps = window.promptStorage, key = 'slot_' + slot + '_' + name;
    if (value === undefined && ps?.getPromptRecord) return (await ps.getPromptRecord(name, slot))?.data;
    const row = { key, data: value, timestamp: Date.now(), updated: new Date().toISOString() };
    if (ps?.db) {
      if (value === undefined) return (await transact(ps.db, ps.storeName, 'readonly', s => s.get(key)))?.data;
      await transact(ps.db, ps.storeName, 'readwrite', s => value === null ? s.delete(key) : s.put(row));
      localStorage.removeItem('prompt_' + key);
    } else if (value === undefined) return JSON.parse(localStorage.getItem('prompt_' + key) || 'null')?.data;
    else if (value === null) localStorage.removeItem('prompt_' + key);
    else localStorage.setItem('prompt_' + key, JSON.stringify(row));
  }
  // Native exports enumerate a fixed set of built-in prompt names. Preserve
  // these two additional records in a full backup without changing that list.
  function includeInBackups(ps) {
    if (!ps?.getAllPrompts || ps.__tavernBackups) return;
    const original = ps.getAllPrompts;
    ps.getAllPrompts = async function (slot = this.slotId) {
      const result = await original.apply(this, arguments);
      if (slot && result && !Array.isArray(result)) {
        for (const key of [CARD,SETTINGS]) {
          const value = await prompt(slot, key);
          if (value) result[key] = value;
        }
      }
      return result;
    };
    ps.__tavernBackups = true;
  }
  async function library(action, id, preset) {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('MeijuTavernPresets', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('presets', {keyPath:'id'});
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const mode = action === 'get' || action === 'list' ? 'readonly' : 'readwrite';
      return await transact(db, 'presets', mode, store => {
        if (action === 'list') return store.getAll();
        if (action === 'get') return store.get(id);
        if (action === 'save') return store.put({id, preset});
        if (action === 'delete') return store.delete(id);
        throw new Error('未知操作');
      });
    } finally { db.close(); }
  }
  function names(data, user) {
    return {character: data?.name || '角色', user: user?.trim() || '用户'};
  }
  function greetings(data) {
    return [data.first_mes, ...(data.alternate_greetings || [])].filter(s => typeof s === 'string' && s.trim());
  }
  function bookFor(data, user) {
    const source = data?.character_book;
    if (!source?.entries || !Object.keys(source.entries).length) return null;
    // Keep the original in the slot. A single entry above the world engine's
    // entire request budget can never fit, but must not disable the other entries.
    const pairs = Object.entries(source.entries);
    const fit = pairs.filter(([,entry]) => typeof entry?.content === 'string' && entry.content.length <= 12000);
    const name = source.name || data.name;
    const book = fit.length ? window.MeijuWorldInfoEngine.parseWorldInfo(
      fit.length === pairs.length ? source : {...source, entries:Object.fromEntries(fit)}, name
    ) : {name,entries:[]};
    const context = names(data, user);
    for (const entry of book.entries) {
      entry.content = codec.expand(entry.content, context);
      for (const field of ['key','keysecondary']) entry[field] = entry[field].map(s => codec.expand(s, context));
    }
    return { ...book, skipped:pairs.length - fit.length, id:'mobile-embedded', enabled:true, adultOnly:source.adultOnly === true };
  }
  function body(data, user) {
    const context = names(data, user);
    const profile = {};
    for (const key of ['name','description','personality','scenario','mes_example','system_prompt','post_history_instructions',
      'creator_notes','characters','roles','diary_rules','diary_author','diary_authors','age','tags']) {
      const value = data[key];
      if (value != null && value !== '') profile[key] = typeof value === 'string' ? codec.expand(value, context) : value;
    }
    return profile;
  }
  function profileText(data, user = active?.user) {
    const profile = body(data, user);
    delete profile.creator_notes; // Author notes are for the reader, not dialogue instructions.
    return window.MeijuPersona.formatPersona(profile);
  }
  async function saveCard(slot, draft) {
    const data = codec.parse(draft.data).data;
    const meiju = { user:draft.user.trim(), greeting:draft.greeting, presetId:draft.presetId || '' };
    if (draft.withBook === false) meiju.withBook = false;
    // Deliberately kept outside data. Neither formatPersona nor card macros
    // may serialize a full transcript or the extra books into a prompt.
    if (draft.archive) meiju.archive = draft.archive;
    if (draft.books?.length) meiju.books = draft.books;
    const v3 = draft.spec === 'chara_card_v3';
    await prompt(slot, CARD, {spec:v3 ? 'chara_card_v3' : 'chara_card_v2', spec_version:v3 ? '3.0' : '2.0', data, meiju});
  }
  async function load(slot, manager) {
    active = null;
    includeInBackups(window.promptStorage);
    if (window.promptStorage && !window.promptStorage.db) await window.promptStorage.ensureReady?.();
    const [record, settings] = await Promise.all([prompt(slot, CARD), prompt(slot, SETTINGS)]);
    const data = record ? codec.parse(record).data : null;
    const user = String(settings?.user ?? record?.meiju?.user ?? '').trim() || '用户';
    const savedKey = localStorage.getItem(selection);
    const id = savedKey ?? settings?.presetId ?? record?.meiju?.presetId;
    const entry = typeof id === 'string' && id ? await library('get', id) : null;
    if (savedKey === null && entry) remember(id);
    const profile = data && body(data, user);
    let book = null;
    if (data && record.meiju?.withBook !== false) {
      try { book = bookFor(data, user); } catch (_) { /* A damaged optional book must not lock a saved slot. */ }
    }
    if (activeSlot() !== slot) throw new Error('槽位已切换，请重新打开');
    const sources = Array.isArray(record?.meiju?.books) ? record.meiju.books : [];
    const extraBooks = sources.flatMap((source,i) => {
      try {
        const normalized = bookFor({name:data.name,character_book:source},user);
        return normalized ? [{...normalized,id:'mobile-attached-'+i}] : [];
      } catch (_) { return []; }
    });
    const saved = record?.meiju?.archive;
    const archive = saved?.rows?.length && Array.isArray(saved.rows) && Array.isArray(saved.summaries) &&
      Array.isArray(saved.states) && Number.isInteger(saved.boundary) && saved.rows.every(row =>
        Number.isInteger(row?.floor) && ['user','assistant'].includes(row.role) && typeof row.content === 'string') ? saved : null;
    active = {slot, user, data, profile, book, extraBooks, archive, preset:entry?.preset, presetId:entry?.id || ''};
    if (!data) return '';
    // The original game reloads a sister template on affection changes and
    // rebuilds systemPromptTemplate in _doSendMessage. Keep both paths neutral.
    const pin = async function () {
      this.__meijuTavernCard = true;
      this.characterPrompt = {...profile};
      this.systemPromptTemplate = basePrompt;
      this.systemPrompt = basePrompt + (this.callDeepseekAPI ? '' : '\n{MEMORY_CONTEXT}');
      return this.characterPrompt;
    };
    manager.loadCharacterPrompt = manager.refreshCharacterPrompt = pin;
    manager.loadLatestDiaryToPrompt = async () => {}; // MobileDiaryMemory adds the scoped diary once.
    await pin.call(manager);
    return archive ? '' : codec.expand(greetings(data)[record.meiju?.greeting] || '', names(data, user));
  }
  function current() { return active?.slot === activeSlot() ? active : null; }
  async function select(presetId, preset, slot) {
    if (slot !== current()?.slot || window.MeijuMobileHome.busy()) throw new Error('请在原槽位空闲时保存');
    remember(presetId);
    Object.assign(active, {presetId, preset});
  }
  function sectionsFor(data, user) {
    const profile = body(data, user);
    const desc = [profile.description];
    for (const key of ['characters','roles']) if (profile[key]) desc.push(JSON.stringify(profile[key]));
    return {
      charDescription: desc.filter(Boolean).join('\n'),
      charPersonality: profile.personality || '',
      scenario: profile.scenario || '',
      dialogueExamples: profile.mes_example || '',
      system_prompt: profile.system_prompt || '',
      post_history_instructions: profile.post_history_instructions || ''
    };
  }
  function apply(messages, {data, persona, user, trigger, temporary = false, opening = false, userPersona}) {
    const preset = current()?.preset;
    const prompts = window.MeijuTavernPreset;
    if (!data && !preset) return {messages: userPersona ? prompts.withUserPersona(messages, userPersona) : messages};
    const profile = data || persona;
    const context = names(profile, user);
    const sections = data ? sectionsFor(data, user) : {system_prompt:'',post_history_instructions:''};
    if (userPersona?.description) sections.personaDescription = window.MeijuMobileTavernUI.kit.newId();
    let rows = messages;
    if (data) {
      const who = '当前角色为' + context.character + '，用户称呼为' + context.user + '。';
      rows = [...rows];
      const index = rows.findIndex(row => row.role === 'system' && !row.content?.startsWith?.('【世界书】'));
      if (index < 0) rows.unshift({role:'system', content:who});
      else rows[index] = {...rows[index], content:who + '\n' + rows[index].content};
      if (opening) rows.push({role:'user',content:'请以角色身份自然开场，直接输出一段开场白。'});
    }
    if (!temporary) rows = window.MeijuPersona.prepare(rows, {persona:data ? null : persona});
    const result = window.MeijuTavernPreset.apply(preset, rows, {...context, persona:profile,
      sections, trigger:trigger || 'normal'});
    rows = result.messages;
    const options = preset && result.options;
    const depth = data?.extensions?.depth_prompt;
    if (typeof depth?.prompt === 'string' && depth.prompt.trim()) {
      const role = ['assistant','user','system'].includes(depth.role) ? depth.role : 'system';
      const indices = rows.flatMap((row,i) => row.role === 'system' ? [] : [i]);
      const count = Math.max(0, Math.floor(Number(depth.depth ?? 4)) || 0);
      const index = count ? indices.at(-Math.min(indices.length, count)) ?? rows.length : rows.length;
      rows.splice(index, 0, {role, content:codec.expand(depth.prompt, context)});
    }
    if (userPersona) rows = prompts.withUserPersona(rows, userPersona, sections.personaDescription);
    return {messages:rows, options:{_meijuTavernPrepared:true, ...(options ? {_meijuTavern:options} : {})}};
  }
  window.MeijuMobileTavern = Object.freeze({
    sharedPreset:'手机', selectedEntry, useSyncedPreset, remember,
    load, current, saveCard, removeCard:slot => prompt(slot, CARD, null), library, select,
    apply, profileText, bookFor, greetings, names
  });
})();
