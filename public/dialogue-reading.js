/* Presentation only: preserve text and existing safe-renderer nodes exactly. */
(function (root) {
  'use strict';
  if (root.MeijuDialogueReading) return;
  const protectedContent = 'pre,code,kbd,samp,a,button,script,style,textarea,svg,math,.chat-code,.character-heart,[data-mj-reading],.mj-reading-prose,.mj-reading-parenthetical';
  const closing = { '(': ')', '（': '）' };

  function protectedEnd(text, start) {
    if (!'[!`<＜hHwW'.includes(text[start])) return start;
    const tail = text.slice(start);
    const link = /^!?\[[^\]\r\n]*\]\(/u.exec(tail);
    if (link) {
      let depth = 1;
      for (let i = start + link[0].length; i < text.length; i++) {
        if (text[i] === '\\') { i++; continue; }
        if (text[i] === '(') depth++;
        if (text[i] === ')' && !--depth) return i + 1;
      }
    }
    const ticks = /^`+/u.exec(tail);
    if (ticks) {
      let end = text.indexOf(ticks[0], start + ticks[0].length);
      while (end >= 0 && (text[end - 1] === '`' || text[end + ticks[0].length] === '`')) end = text.indexOf(ticks[0], end + ticks[0].length);
      if (end >= 0) return end + ticks[0].length;
    }
    const angle = /^(?:<[^<>\r\n]+>|＜[^＜＞\r\n]+＞)/u.exec(tail);
    if (angle) return start + angle[0].length;
    const url = /^(?:https?:\/\/|www\.)[^\s<>"'`（）]+/iu.exec(tail);
    if (url) {
      let value = url[0];
      while (value.endsWith(')') && (value.match(/\)/g)?.length || 0) > (value.match(/\(/g)?.length || 0)) value = value.slice(0, -1);
      value = value.replace(/[，。；！、]+$/u, '');
      return start + value.length;
    }
    return start;
  }
  function span(doc, kind, text) {
    const node = doc.createElement('span');
    node.className = 'mj-reading-' + kind; node.textContent = text; return node;
  }
  function appendRange(fragment, text, start, end, kind, doc) {
    let plain = start;
    for (let i = start; i < end;) {
      const literal = protectedEnd(text, i);
      if (literal > i && literal <= end) {
        if (plain < i) fragment.append(span(doc, kind, text.slice(plain, i)));
        fragment.append(text.slice(i, literal)); i = plain = literal;
      } else i++;
    }
    if (plain < end) fragment.append(span(doc, kind, text.slice(plain, end)));
  }
  function singleStar(line, i) {
    if (line[i - 1] === '*' || line[i + 1] === '*') return false;
    // Keep escaped literals and products such as 2*3*4 or x*y*z intact.
    let slash = i;
    while (slash && line[slash - 1] === '\\') slash--;
    return (i - slash) % 2 === 0 && !(/[\w]/.test(line[i - 1] || '') && /[\w]/.test(line[i + 1] || ''));
  }
  function appendLine(fragment, line, doc) {
    // Pair brackets once, so a long unfinished parenthesis does not rescan
    // the remaining line for every nested opener.
    const stack = [], ranges = [], marks = [];
    let star = -1;
    for (let i = 0; i < line.length;) {
      const literal = protectedEnd(line, i);
      if (literal > i) { i = literal; continue; }
      if (line[i] === '*' && singleStar(line, i)) {
        if (star !== -1 && !/\s/u.test(line[i - 1])) {
          marks.push(star, i);
          star = -1;
        } else star = /\S/u.test(line[i + 1] || '') ? i : -1;
      } else if (closing[line[i]]) stack.push({ start: i, close: closing[line[i]] });
      else if (line[i] === ')' || line[i] === '）') {
        const open = stack.pop();
        if (open?.close === line[i]) { if (!stack.length) ranges.push([open.start, i + 1]); }
        else stack.length = 0;
      }
      i++;
    }
    // The two kinds of asides may nest. Keep the delimiters in textContent
    // for consumers of the raw text, but out of the visible and spoken line.
    let cursor = 0, next = 0;
    function emit(end, inParens) {
      const kind = () => inParens || next % 2 ? 'parenthetical' : 'prose';
      while (marks[next] < end) {
        const pos = marks[next];
        appendRange(fragment, line, cursor, pos, kind(), doc);
        const mark = span(doc, 'format-mark', '*');
        mark.hidden = true;
        fragment.append(mark);
        next++;
        cursor = pos + 1;
      }
      appendRange(fragment, line, cursor, end, kind(), doc);
      cursor = end;
    }
    for (const [start, end] of ranges) { emit(start, false); emit(end, true); }
    emit(line.length, false);
  }
  function decorateText(doc, text) {
    const fragment = doc.createDocumentFragment(), lines = text.split(/(\r\n|\r|\n)/);
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i], mark = i % 2 === 0 && /^[\t ]*([~`])\1{2,}/u.exec(line);
      if (i % 2 || mark || fence) {
        fragment.append(line);
        if (mark && !fence) fence = { character: mark[1], length: mark[0].trimStart().length };
        else if (mark && mark[1] === fence?.character && mark[0].trimStart().length >= fence.length && !line.slice(mark[0].length).trim()) fence = null;
      } else appendLine(fragment, line, doc);
    }
    return fragment;
  }
  function format(element) {
    if (!element || element.dataset.mjReading || element.closest('pre,code,a,.chat-code,.character-heart,.message.user,.message.tool')) return false;
    const doc = element.ownerDocument, walker = doc.createTreeWalker(element, 4), nodes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.data && !node.parentElement?.closest(protectedContent)) nodes.push(node);
    let changed = false;
    for (const node of nodes) {
      const fragment = decorateText(doc, node.data);
      if (fragment.textContent === node.data && fragment.querySelector('[class^="mj-reading-"]')) { node.replaceWith(fragment); changed = true; }
    }
    if (nodes.length) element.dataset.mjReading = 'parenthetical';
    return changed;
  }
  root.MeijuDialogueReading = { format };
})(globalThis);
