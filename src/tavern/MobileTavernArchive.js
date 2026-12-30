/* SillyTavern JSONL + Yuzuki Memory. Only import visible text, never execute file contents. */
(function () {
  'use strict';
  if (window.MeijuTavernArchive) return;

  const list = value => Array.isArray(value) ? value : [];
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  const string = value => typeof value === 'string' ? value.trim() : '';
  const visible = row => object(row) && !row.hidden && !row.deleted && !row.disabled && row.enabled !== false;
  const field = (source, ...keys) => keys.map(key => string(source?.[key])).find(Boolean) || '';
  const name = value => /^(?:unused|undefined|null)$/i.test(string(value)) ? '' : string(value);

  function plain(value) {
    return string(value)
      .replace(/<(think|thinking|reasoning|analysis|tool_call|tool_result|function_call)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
      .replace(/^[\s\S]*?<\/(?:think|thinking|reasoning|analysis)\s*>/i, '').trim();
  }

  function timestamp(raw) {
    const text = string(raw);
    if (typeof raw === 'number' || /^\d+$/.test(text)) {
      const n = Number(raw);
      return new Date(n >= 1e9 && n < 1e10 ? n * 1000 : n).getTime();
    }
    // Legacy ST "humanized" dates were written in UTC.
    const m = text.match(/^(\d{4})-(\d\d?)-(\d\d?)\s*@\s*(\d\d?)h\s*(\d\d?)m\s*(\d\d?)s(?:\s*(\d{1,3})ms)?$/);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +(m[7] || 0));
    return Date.parse(text.replace(/(\d)(am|pm)$/i, '$1 $2'));
  }

  function message(row, floor) {
    const hidden = row.is_yzm_hidden_floor === true;
    if (!visible(row) || row.is_hidden || row.is_deleted || row.extra?.isSmallSys || row.extra?.isHidden ||
        row.type === 'system' || row.extra?.type === 'system' ||
        (row.is_system && !hidden) || (row.role && !['assistant', 'user'].includes(row.role))) return;
    const role = row.is_user === true || row.role === 'user' ? 'user' :
      row.is_user === false || row.role === 'assistant' ? 'assistant' : null;
    if (!role) return;
    const swipes = list(row.swipes);
    const index = row.swipe_id;
    const selected = Number.isInteger(index) && index >= 0 ? swipes[index] : undefined;
    // ST's mes can hold a manual edit absent from every swipe. Never restore the discarded variants.
    let text = row.mes ?? row.content;
    if (typeof selected === 'string' && (typeof text !== 'string' || !text.trim() || swipes.includes(text))) text = selected;
    const content = plain(text);
    if (!content) return;
    const time = timestamp(row.send_date ?? row.timestamp ?? row.swipe_info?.[index]?.send_date);
    const result = { floor, role, content };
    if (Number.isFinite(time)) result.timestamp = time;
    if (hidden) result.hidden = true;
    return result;
  }

  const valid = n => Number.isSafeInteger(n) && n >= 0;
  function mergeRanges(ranges) {
    const merged = [];
    for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
      else merged.push({ ...range });
    }
    return merged;
  }

  // Yuzuki's visible labels are inclusive. The stored task/segment ranges are half-open.
  function rangesFor(label, range) {
    const ranges = [];
    for (const part of string(label).split(/[\r\n,，、;；]+/)) {
      const m = part.match(/^\s*(?:楼层[:：]?\s*)?[第#]?\s*(\d+)\s*[层楼]?\s*(?:[-~～－—–至到]\s*[第#]?\s*(\d+)\s*[层楼]?)?\s*$/);
      if (!m) continue;
      const start = Number(m[1]), end = Number(m[2] ?? m[1]);
      if (valid(start) && valid(end) && start <= end) ranges.push({ start, end });
    }
    if (ranges.length) return mergeRanges(ranges);
    if (valid(range?.start) && valid(range?.end) && range.end > range.start) {
      return [{ start: range.start, end: range.end - 1 }];
    }
    return [];
  }

  const scopeId = scope => string(scope?.id ?? scope?.scopeId ?? scope);
  const floorLabel = source => field(source, 'floor', '楼层数', '楼层范围', '楼层', 'rangeLabel', 'range', 'floors');
  const summaryBody = source => plain(field(source, '总结内容', 'summary', 'content', '内容', '正文', '时间线'));
  const unresolved = source => plain(field(source, '未解决问题', 'unresolved', '问题'));
  const remark = source => plain(field(source, '备注', 'remark', 'note', 'notes'));
  const stateTables = {
    character_profile: '角色档案', character_status: '角色状态', item_tracking: '物品追踪',
    world_setting: '世界设定', todo: '待办事项',
  };

  function readStates(records, tables) {
    const states = [];
    for (const [kind, label] of Object.entries(stateTables)) {
      if (tables.get(kind)?.hidden) continue;
      for (const row of list(records[kind]).filter(visible)) {
        if (!object(row.values)) continue;
        const values = row.values;
        const who = field(values, '角色名', '物品名称', '设定名', '姓名', '名称', 'name');
        const parts = [], tasks = [];
        for (const [key, raw] of Object.entries(values)) {
          if (/^(?:reasoning|script|system_prompt|prompt|command|extra|metadata)$/i.test(key)) continue;
          const value = Array.isArray(raw) ? raw.map(plain).filter(Boolean).join('、')
            : typeof raw === 'string' ? plain(raw) : ['number', 'boolean'].includes(typeof raw) ? String(raw) : '';
          const label = key.replace(/^#/, '');
          const target = kind === 'character_profile' && /^(待办事项|约定|待办)$/.test(label) ? tasks : parts;
          if (value) target.push(label + '：' + value);
        }
        if (parts.length) states.push({ kind, title: label + (who ? ' · ' + who : ''), content: parts.join('\n') });
        if (tasks.length) states.push({ kind: 'todo', title: '待办与约定' + (who ? ' · ' + who : ''), content: tasks.join('\n') });
      }
    }
    return states;
  }

  function addNotes(target, source) {
    for (const key of ['unresolved', 'remark']) {
      if (!source[key]) continue;
      const lines = new Set([target[key], source[key]].filter(Boolean).join('\n').split('\n'));
      target[key] = [...lines].join('\n');
    }
  }

  function readMemory(memory) {
    const records = memory?.records || {};
    const tables = new Map(list(memory?.tables).filter(object).map(table => [table.id, table]));
    const current = scopeId(memory?.currentFloorScope) || string(memory?.sessionId);
    const entries = [];
    function add(item, scope, type, ranges) {
      if (!item.content && !item.unresolved && !item.remark) return;
      const id = scopeId(scope) || current;
      item.start = ranges[0]?.start ?? null;
      item.end = ranges.at(-1)?.end ?? null;
      item.ranges = ranges;
      if (id && current && id !== current) item.foreign = true;
      if (type === 'manual') item.manual = true;
      const group = JSON.stringify([id, item.kind, item.character || '', item.kind === 'plot' ? item.title : '']);
      entries.push({ group, item, merged: type === 'history' || type === 'optimize' });
    }

    if (!tables.get('memory_summary')?.hidden) {
      for (const row of list(records.memory_summary).filter(visible)) {
        const values = row.values || {};
        const task = row.meta?.yzmMemoryTask || {};
        const title = field(values, '总结标题', '标题', 'title', 'name') || '主线总结';
        const kind = /支[线線]|branch/i.test(title) ? 'branch' : 'main';
        const character = field(values, '核心角色', '角色名', '主视角', 'character');
        const base = { title, kind };
        if (character) {
          base.character = character;
          if (kind === 'branch' && !title.includes(character)) base.title += ' · ' + character;
        }
        const scope = row.floorScope || task.floorScope || task.range?.floorScope;
        const segments = list(row.summarySegments);
        if (!segments.length) {
          const item = { ...base, content: summaryBody(values) };
          addNotes(item, { unresolved: unresolved(values), remark: remark(values) });
          add(item, scope, task.summaryType, rangesFor(floorLabel(values), task.range || values.range));
          continue;
        }
        // The parent values normally contain a copy of all segments, including hidden ones.
        const parts = segments.filter(visible);
        const complete = parts.length === segments.length;
        if (complete && !parts.some(summaryBody) && summaryBody(values)) {
          const item = { ...base, content: summaryBody(values) };
          addNotes(item, { unresolved: unresolved(values), remark: remark(values) });
          add(item, scope, task.summaryType, rangesFor(floorLabel(values), task.range || values.range));
          continue;
        }
        function extraNotes(get) {
          const present = new Set(parts.flatMap(segment => get(segment).split('\n')));
          return get(values).split('\n').filter(line => !present.has(line)).join('\n');
        }
        for (const segment of parts) {
          const item = { ...base, content: summaryBody(segment) };
          addNotes(item, { unresolved: unresolved(segment), remark: remark(segment) });
          if (segment === parts.at(-1) && complete) {
            addNotes(item, { unresolved: extraNotes(unresolved), remark: extraNotes(remark) });
          }
          const single = segments.length === 1;
          const ranges = rangesFor(floorLabel(segment) || (single && floorLabel(values)),
            segment.range || (single && task.range));
          add(item, segment.floorScope || segment.range?.floorScope || scope, segment.summaryType || task.summaryType, ranges);
        }
      }
    }

    if (!tables.get('plot_summary')?.hidden) {
      for (const row of list(records.plot_summary).filter(visible)) {
        for (const [key, label] of [['main', '主线'], ['branch', '支线']]) {
          const lines = field(row.values, label, label + '摘要', '#' + label, key).split(/\n+/).map(string).filter(Boolean);
          const flags = row.hiddenPlotItems?.[key];
          lines.forEach((line, i) => {
            if (Array.isArray(flags) ? flags[i] : row.hiddenKinds?.[key]) return;
            const meta = row.plotItemMeta?.[key]?.[i] || {};
            if (!visible(meta)) return;
            add({ kind: 'plot', title: '剧情小结 · ' + label, content: plain(line) },
              meta.floorScope || meta.sourceRange?.floorScope || row.floorScope, '', rangesFor(meta.floor, meta.sourceRange));
          });
        }
      }
    }

    // History/optimized summaries supersede fully covered automatic segments of the same storyline.
    // Keep unrelated viewpoints, manual notes and partial overlaps intact.
    const merged = entries.filter(e => e.merged && e.item.content && e.item.ranges.length);
    const seen = new Map();
    for (const entry of entries) {
      const { item, group } = entry;
      if (!entry.merged && !item.manual && item.ranges.length) {
        const replacement = merged.find(e => e.group === group && item.ranges.every(r =>
          e.item.ranges.some(m => m.start <= r.start && m.end >= r.end)));
        if (replacement) { addNotes(replacement.item, item); continue; }
      }
      const key = JSON.stringify([group, item.ranges, item.content]);
      if (seen.has(key)) addNotes(seen.get(key), item);
      else seen.set(key, item);
    }
    return { summaries: [...seen.values()], states: readStates(records, tables) };
  }

  function messageList(value) {
    if (Array.isArray(value)) return value;
    if (!object(value)) return;
    for (const key of ['messages','chat','history','chat_history','conversation','conversationHistory','rows','对话','聊天记录']) {
      if (Array.isArray(value[key])) return value[key];
      if (Array.isArray(value[key]?.messages)) return value[key].messages;
    }
    if (value.data) return messageList(value.data);
  }
  function normalizeRow(row) {
    const sender = row.role ?? row.from ?? row.sender ?? row.author?.role ?? row.type ?? row['角色'];
    const label = string(sender).toLowerCase();
    const role = ['user','human','me','player','用户','我','玩家'].includes(label) ? 'user' :
      ['assistant','model','bot','ai','char','character','gpt','助手','角色','机器人'].includes(label) ? 'assistant' : row.role;
    const raw = row.mes ?? row.content ?? row.text ?? row.message ?? row.value ?? row.parts ?? row['内容'];
    const body=Array.isArray(raw) ? raw.map(p=>typeof p==='string'?p:
      (!p?.type || ['text','input_text','output_text'].includes(p.type)) ? string(p?.text) : '').filter(Boolean).join('\n') :
      object(raw) ? string(raw.text) : raw;
    const flag=row.is_user ?? row.isUser;
    const is_user=flag===1 || flag==='true' ? true : flag===0 || flag==='false' ? false : flag;
    return {...row,role,is_user,mes:body,name:row.name || row.author?.name};
  }
  function parse(text) {
    let raw=text;
    if (typeof text==='string') {
      const clean=text.replace(/^\uFEFF/,'').trim();
      try {raw=JSON.parse(clean);}
      catch {
        raw=[];
        for(const [index,line] of text.split(/\r?\n/).entries()){
          if(!line.trim()) continue;
          try {raw.push(JSON.parse(line.trim()));}
          catch {throw new Error('存档第 '+(index+1)+' 行 JSON 损坏，请检查文件内容');}
        }
      }
    }
    if (!object(raw) && !Array.isArray(raw)) throw Error('请选择聊天记录 JSON 或 JSONL');
    const batch=messageList(raw);
    const source=batch || [raw];
    const rows = [], warnings = [];
    const meta=object(raw?.data) ? raw.data : raw;
    let header, floor = -1, character = '', user = '';
    if(batch && object(meta)){
      character=name(meta.character_name || meta.characterName || meta.character?.name);
      user=name(meta.user_name || meta.userName);
      if(meta.chat_metadata && !source[0]?.chat_metadata)header=meta;
    }
    for (const [index, item] of source.entries()) {
      if (!object(item)) throw new Error('第 ' + (index + 1) + ' 行不是聊天消息');
      const row = normalizeRow(item);
      if (row.chat_metadata != null || (row.user_name != null || row.character_name != null) && row.mes == null) {
        if (header || floor >= 0) throw new Error('检测到多个聊天存档，请一次导入一份');
        header = row;
        continue;
      }
      const result = message(row, ++floor);
      if (!result) continue;
      if (result.role === 'user') user = name(row.name) || user;
      else character = name(row.name) || character;
      rows.push(result);
    }
    if (!rows.length) throw new Error('未找到可续聊的消息，请检查 JSON 或 JSONL 中的发言人和正文');
    const memory = header?.chat_metadata?.yuzukiMemory;
    const { summaries, states } = readMemory(memory);
    const ranges = summaries.filter(s => !s.foreign && s.kind === 'main' && s.content).flatMap(s => s.ranges);
    let boundary = -1;
    if (ranges.some(r => r.end > floor)) warnings.push('有总结超出存档末层，未用它自动划分。请核对续聊起点。');
    for (const range of mergeRanges(ranges.filter(r => r.end <= floor))) {
      const gap = rows.find(r => r.floor > boundary && r.floor < range.start);
      if (gap) {
        warnings.push('第 ' + gap.floor + ' 层起缺少连续主线总结，已保留后续原文。');
        break;
      }
      boundary = range.end;
    }
    if (summaries.some(s => s.foreign)) warnings.push('前篇记忆已保留，不计入本篇总结楼层。');
    if (summaries.some(s => !s.foreign && s.kind !== 'plot' && s.start === null)) {
      warnings.push('部分总结未标明楼层，仅作背景资料。');
    }
    if (boundary < 0 && !ranges.length) warnings.push('没有可定位到本篇的主线总结，将从首条消息保留原文。');
    if (rows.some(row => row.hidden && row.floor > boundary)) warnings.push('部分已折叠消息没有连续总结，续聊将保留这些原文。');
    return {
      character: name(header?.character_name) || character, user: name(header?.user_name) || user,
      rows, summaries, states, boundary, lastFloor: floor, warnings,
    };
  }

  function split(archive, boundary = archive.boundary) {
    if (!Number.isSafeInteger(boundary) || boundary < -1 || boundary > archive.lastFloor) {
      throw new Error('最后总结楼层应在 -1 到 ' + archive.lastFloor + ' 之间');
    }
    const warnings = [...list(archive.warnings)];
    if (boundary > archive.boundary) warnings.push('手动分界超过连续总结范围，部分原文只供回看。');
    return { boundary, recent: archive.rows.filter(row => row.floor > boundary), warnings };
  }

  window.MeijuTavernArchive = Object.freeze({ parse, split, messageList });
})();
