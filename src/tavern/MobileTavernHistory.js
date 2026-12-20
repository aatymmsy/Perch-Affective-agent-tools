/* A slot owns one immutable Tavern transcript. Only a short editable tail
   enters the chat journal. The archive never doubles as a mobile diary. */
(function () {
  'use strict';
  if (window.MeijuTavernHistory) return;
  const VISIBLE_ROWS = 80, VISIBLE_CHARS = 64000, REPRISE = 10;
  const CHAT_ROWS = 24, CHAT_CHARS = 12000, MEMORY_CHARS = 4600;
  const textOf = content => typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(p => p?.type === 'text').map(p => p.text || '').join('\n') : '';
  const lastFloor = archive => archive.lastFloor ?? archive.rows.at(-1)?.floor ?? -1;
  const archiveForSlot = () => window.MeijuMobileTavern?.current()?.archive;
  const cache = new WeakMap();

  function preview(archive, boundary) {
    const {recent,warnings} = window.MeijuTavernArchive.split(archive, boundary);
    const reprise = !recent.length;
    const rows = reprise ? archive.rows.slice(-REPRISE) : recent;
    let start = rows.length, chars = 0;
    while (start && rows.length - start < VISIBLE_ROWS) {
      const len = rows[start-1].content.length;
      if (chars && chars + len > VISIBLE_CHARS) break;
      chars += len; start--;
    }
    const shown = rows.slice(start);
    const request = windowRows(shown, false);
    return {recent:recent.length, reprise, shown, warnings:warnings || [], request:request.length};
  }

  function seed(journal, archive) {
    const {shown,reprise} = preview(archive,archive.boundary);
    journal.tavernEnd = lastFloor(archive);
    journal.openingState = 'done';
    journal.messages = shown.map(row => ({
      id:journal.sessionId + '_tavern_' + row.floor, role:row.role, content:row.content,
      timestamp:Number.isFinite(row.timestamp) ? row.timestamp : Date.now(), tavernFloor:row.floor,
      ...(reprise ? {tavernReprise:true} : {})
    }));
    // Preserve full individual texts for edits and diary material. Limit what
    // is sent on the request copy, never by overwriting the user's transcript.
    journal.history = shown.slice(-CHAT_ROWS).map(({role,content})=>({role,content}));
  }

  // Keep the newly submitted user message intact. Older rows are clipped from
  // the beginning, at most once, retaining the scene leading into this turn.
  function windowRows(rows, keepInput = true) {
    const kept = [];
    let left = CHAT_CHARS;
    for (let i = rows.length-1; i >= 0 && kept.length < CHAT_ROWS && left > 0; i--) {
      const row = rows[i], text = textOf(row.content);
      if (text.length > left && !(keepInput && i === rows.length-1 && row.role === 'user')) {
        if (left >= 128 && typeof row.content === 'string') kept.push({...row,content:'…'+text.slice(1-left)});
        break;
      }
      kept.push(row); left -= text.length;
    }
    return kept.reverse();
  }

  function indexFor(archive) {
    if (!cache.has(archive)) {
      const summaries = archive.manualBoundary
        ? archive.summaries.filter(s => Number.isInteger(s.end) && s.end <= archive.boundary && !s.foreign)
        : archive.summaries;
      cache.set(archive,window.MeijuTavernRecall.create({...archive,summaries}));
    }
    return cache.get(archive);
  }
  function beforeChange(journal, target) {
    return Number.isInteger(target?.tavernFloor)
      ? Math.min(journal.tavernEnd ?? Infinity,target.tavernFloor-1) : journal.tavernEnd;
  }
  function diaryHistory(history, journal) {
    if (!journal.messages?.[0]?.tavernReprise) return history;
    // The game keeps a rolling suffix. Only the unchanged opening overlap
    // is already summarized. Edited lines are new material.
    const first = journal.messages.findIndex(m => !m.tavernReprise || m.editedAt || m.regeneratedAt);
    if (first < 0) return [];
    return history.slice(-(journal.messages.length-first));
  }

  function prepare(messages, visible, end, options = {}) {
    const archive = archiveForSlot();
    if (!archive) return {messages};
    const boundary = Number.isInteger(end) ? Math.min(end,lastFloor(archive)) : lastFloor(archive);
    const historyStart = messages.findIndex(m => m.role === 'user' || m.role === 'assistant');
    const prefix = historyStart < 0 ? messages.slice() : messages.slice(0,historyStart);
    const turns = historyStart < 0 ? [] : messages.slice(historyStart);
    const kept = windowRows(turns);
    // Query from the live, selected branch. Never read a discarded variant as
    // a query or expose internal game prompts / metadata to the search engine.
    const sent = options.historyDisabled ? kept.slice(-1) : kept;
    const suffix = sent.length ? visible.slice(-sent.length) : [];
    const query = suffix.map(m => ({role:m.role, content:textOf(m.content),
      ...(Number.isInteger(m.tavernFloor) ? {floor:m.tavernFloor} : {})}));
    const excludeFromFloor = query.find(m => Number.isInteger(m.floor) && m.floor <= boundary)?.floor;
    const prior = visible.slice(0,visible.length-suffix.length);
    const newRows = prior.filter(m => !Number.isInteger(m.tavernFloor) || m.tavernFloor > boundary);
    // A still-open long session also needs access to its earlier, newly written
    // turns, without adding them to the immutable pre-migration archive.
    let session = null;
    if (newRows.length && !options.historyDisabled) {
      const rows = newRows.map((m,i)=>({role:m.role,content:textOf(m.content),floor:i+1}));
      const local = {rows,summaries:[],states:[],character:archive.character,user:archive.user,boundary:-1};
      session = window.MeijuTavernRecall.create(local).recall(query.map(({role,content})=>({role,content})),
        {boundary:rows.length,maxChars:1100});
    }
    const extra = session?.text ? '\n\n【本次会话更早的原文，编号仅属本次会话】\n'+session.text : '';
    const recalled = indexFor(archive).recall(query, {boundary,excludeFromFloor,maxChars:MEMORY_CHARS-extra.length});
    const items = [...recalled.items,...(session?.items || []).map(i=>({...i,kind:'session'}))];
    const memory = ((recalled.text || '')+extra).trim();
    if (memory) prefix.push({role:'system',content:memory});
    return {messages:[...prefix,...kept], report:{items, chars:memory.length, turns:sent.length,
      chatChars:sent.reduce((n,m)=>n+textOf(m.content).length,0), boundary}};
  }
  window.MeijuTavernHistory = Object.freeze({preview,seed,beforeChange,diaryHistory,prepare,lastFloor,
    limits:{rows:CHAT_ROWS,chars:CHAT_CHARS,recall:MEMORY_CHARS}});
})();
