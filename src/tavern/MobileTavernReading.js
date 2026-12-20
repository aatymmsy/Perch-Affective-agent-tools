/* TRANS-AM reading view. This projection never replaces the source message in the journal.
   Only known wrappers are interpreted. No imported HTML, JS, CSS or regular expressions run. */
(function () {
  'use strict';
  if (window.MeijuTavernReading) return;

  const opener = /<(?:ta|tw)_(?:plan|zh|source|hub|inner|npc_inner|record|status|time|choices)\s*>/i;
  const tag = /<(\/?)(?:(?:ta|tw)_(plan|zh|source|hub|inner|npc_inner|record|status|time|choices|user_record|noise_pad)|(type))\s*>/gi;
  const scalar = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

  function parse(text) {
    if (typeof text !== 'string' || !opener.test(text)) return null;
    // A quoted tag in ordinary dialogue is not a preset response.
    if (!/^\s*<(?:ta_|tw_|type>)/i.test(text)) return null;
    const story = [], sections = [], source = [];
    let mode = '', start = 0, value = '';
    const flush = () => {
      const copy = value.trim();
      if (copy) {
        if (mode === 'source') source.push({kind:'text', copy});
        else if (['record','status','hub'].includes(mode)) sections.push({kind:mode, copy});
        else if (mode !== 'plan' && mode !== 'type' && mode !== 'noise_pad' && mode !== 'user_record') {
          story.push({kind:mode || 'text',copy});
        }
      }
      value = '';
    };
    // A cut-off closing tag must not swallow the next section. zh is a transparent
    // wrapper. user_record is a nested annotation, already represented by the user turn.
    let userRecord = false;
    for (const m of text.matchAll(tag)) {
      const kind = (m[2] || m[3]).toLowerCase();
      // A plan can itself mention tags. Keep everything through its matching close
      // out of the reading view, even if that includes examples of the output.
      if (mode === 'plan' && !(m[1] && kind === 'plan')) continue;
      if (!userRecord) value += text.slice(start,m.index);
      start = m.index + m[0].length;
      if (kind === 'user_record') { userRecord = !m[1]; continue; }
      userRecord = false;
      flush();
      mode = m[1] || kind === 'zh' ? '' : kind;
    }
    if (!userRecord) value += text.slice(start);
    flush();
    if (!story.some(s => s.kind === 'text')) story.push(...source);
    if (!story.length && !sections.length) {
      story.push({kind:'notice',copy:'这条回复没有可显示的正文。'});
    }
    return {story,sections};
  }

  function preview(text) {
    const parsed = parse(text);
    if (!parsed) return text;
    const lines = parsed.story.filter(s => s.kind === 'text' || s.kind === 'notice').map(s => s.copy);
    return lines.join('\n').trim() || parsed.sections.find(s => s.kind === 'record')?.copy ||
      parsed.story.map(s => s.copy).join('\n') || '人物与状态';
  }

  function node(doc, name, copy = '', tagName = 'span') {
    const el = doc.createElement(tagName);
    el.className = 'mj-ta-' + name;
    if (copy) el.textContent = copy;
    return el;
  }
  function staticPart(el) {
    el.setAttribute('data-mj-typewriter-ignore','');
    return el;
  }
  function paragraph(doc, text) {
    const heading = /^#{1,4}\s+(.+)$/.exec(text);
    const emphasis = /^(\*{2,3})([^*]+)\1$/.exec(text);
    const el = node(doc,heading ? 'heading' : emphasis ? 'emphasis' : 'line');
    const line = (heading?.[1] || emphasis?.[2] || text).replace(/<\/?(?:small|sub)>/gi,'');
    // Preserve pronunciation without ever treating arbitrary markup as HTML.
    let start = 0;
    const literal = part => {
      if (!part) return;
      const span = node(doc,'prose',part);
      window.MeijuDialogueReading?.format(span, {plain:true});
      el.append(span);
    };
    for (const m of line.matchAll(/<ruby>([^<>]+)<rt>([^<>]+)<\/rt><\/ruby>/gi)) {
      literal(line.slice(start,m.index));
      const ruby = node(doc,'ruby',m[1],'ruby');
      ruby.append(node(doc,'reading',m[2],'rt'));
      el.append(ruby);
      start = m.index + m[0].length;
    }
    literal(line.slice(start));
    return el;
  }

  function record(doc, text) {
    const lines = node(doc,'notes');
    for (const line of text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      const m = /^([^:：\n]{1,12})[：:]\s*(.+)$/.exec(line);
      const item = node(doc,'note');
      if (m) item.append(node(doc,'label',m[1]));
      item.append(m ? m[2] : line);
      lines.append(item);
    }
    return lines;
  }
  function relations(doc, text) {
    let data;
    try { data = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi,'')); } catch {}
    const list = node(doc,'people');
    const people = Array.isArray(data?.characters) ? data.characters : [];
    for (const person of people) {
      const name = scalar(person?.name);
      if (!name) continue;
      const entry = node(doc,'person');
      const head = node(doc,'name',name);
      if (person.present === true) head.append(node(doc,'present','在场'));
      entry.append(head);
      const info = [scalar(person.stage),scalar(person.reason)].filter(Boolean);
      if (info.length) entry.append(node(doc,'about',info.join(' · ')));
      list.append(entry);
    }
    // Do not paste a corrupt or unsupported JSON payload into a reading view.
    if (!list.childElementCount) list.append(node(doc,'notice',/^[\[{]/.test(text) || text.startsWith('```')
      ? '人物关系数据不完整' : text));
    return list;
  }
  const labels = {hub:'人物关系',record:'本轮记录',status:'当前状态'};
  function appendSections(root, sections, standalone) {
    if (!sections.length) return;
    const doc = root.ownerDocument;
    const foot = staticPart(node(doc,'foot')), tabs = node(doc,'tabs');
    const panels = new Map();
    for (const {kind,copy} of sections) {
      let panel = panels.get(kind);
      if (!panel) {
        panel = node(doc,'panel');
        panels.set(kind,panel);
        const btn = node(doc,'tab',labels[kind],'button');
        btn.type = 'button';
        const open = standalone && panels.size === 1;
        btn.setAttribute('aria-expanded',String(open));
        panel.hidden = !open;
        tabs.append(btn);
      }
      panel.append(kind === 'hub' ? relations(doc,copy) : record(doc,copy));
    }
    foot.append(tabs,...panels.values());
    root.append(foot);
  }

  function render(element) {
    if (!element || element.classList.contains('mj-ta-story')) return false;
    const parsed = parse(element.textContent);
    if (!parsed) return false;
    const doc = element.ownerDocument, fragment = doc.createDocumentFragment();
    for (const {kind,copy} of parsed.story) {
      if (kind === 'time') {
        fragment.append(staticPart(node(doc,'time',copy)));
      } else if (kind === 'inner' || kind === 'npc_inner') {
        fragment.append(node(doc,'inner',copy.replace(/^\*([^*]+)\*$/s,'$1')));
      } else {
        for (const line of copy.split(/\r?\n/)) {
          if (line.trim()) fragment.append(paragraph(doc,line.trim()));
        }
      }
    }
    appendSections(fragment,parsed.sections,!parsed.story.some(s => s.kind !== 'time'));
    element.replaceChildren(fragment);
    element.classList.add('mj-ta-story');
    return true;
  }

  function selectPanel(foot, index) {
    for (const [i,btn] of Array.from(foot.firstElementChild.children).entries()) {
      btn.setAttribute('aria-expanded',String(i === index));
      foot.children[i+1].hidden = i !== index;
    }
  }
  // The archive searches the original text. Reveal an appendix match without
  // moving the viewport, or let the reader show the source for a hidden field.
  function showMatch(element, query) {
    const matches = el => el.textContent.toLowerCase().includes(query);
    if (!matches(element)) return false;
    if ([...element.children].some(el => !el.classList.contains('mj-ta-foot') && matches(el))) return true;
    const index = [...element.querySelectorAll('.mj-ta-panel')].findIndex(matches);
    if (index >= 0) selectPanel(element.querySelector('.mj-ta-foot'), index);
    return true;
  }
  // The original history dialog clones the chat DOM. Delegation also works on those copies.
  document.addEventListener('click', event => {
    const tab = event.target?.closest?.('.mj-ta-foot .mj-ta-tab');
    if (!tab) return;
    const tabs = tab.parentElement, foot = tabs.parentElement;
    const expand = tab.getAttribute('aria-expanded') !== 'true';
    const scroller = foot.closest('#chat-history-area,#chat-history-modal-content,.mt-body,.temporary-chat-messages');
    selectPanel(foot,expand ? Array.from(tabs.children).indexOf(tab) : -1);
    if (expand && scroller) {
      const view = scroller.getBoundingClientRect(), bounds = foot.getBoundingClientRect();
      const offset = Math.min(bounds.bottom-view.bottom+12, bounds.top-view.top-12);
      if (offset > 0) scroller.scrollTop += offset;
    }
  });
  window.MeijuTavernReading = {parse,render,preview,showMatch};
})();
