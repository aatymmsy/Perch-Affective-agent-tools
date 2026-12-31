'use strict';
const $ = selector => document.querySelector(selector);
const token = $('meta[name="agent-token"]').content;
const deletingSessions = new Set();
let activeRun = null, startingRun = false;
let deleteSlotTarget = null, deletingSlot = false;
const starter = MeijuConversationStarter;
const openingButtons = document.querySelectorAll('#opening-choices [data-opening-mode]');
const referenceButton = $('#resend-references');
let referenceSession = null;
let pendingImages = [], preparingImages = 0;
let pendingApprovals = [], permissionSaving = false;
let workGroups = new Map(), pendingQuestion = null, renderedQuestionId = null, questionSaving = false;
const questionDrafts = new Map();
const settledQuestions = new Set();
let messageOperation = null, editingMessage = null;
const { places: scenePlaces, fillSelect: fillSceneSelect } = MeijuQijuPlaces;
const sceneSelects = document.querySelectorAll('[data-scene-place]');
const sidebarMedia = matchMedia('(max-width: 600px)');
const sceneWide = matchMedia('(min-width: 1180px)');
let sceneSlotId = null, scenePreference = { mode: 'chat', place: 'garden', period: 'day' }, sceneExpanded = true;
let sceneFrame = null, sceneFrameHost = null, sceneFrameState = 'idle', sceneFrameTimer;
const plainText = content => typeof content==='string'?content:Array.isArray(content)?content.filter(p=>p.type==='text').map(p=>p.text).join('\n'):'';
let state, slotId = localStorage.getItem('meiju-slot'), sessionId = null, session = null, busy = false, streaming = false, toastTimer;
const api = async (path, body, options = {}) => {
  const response = await fetch(`/api${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Agent-Token': token, 'Content-Type': 'application/json' }, signal: options.signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json(); if (!response.ok) { const error = new Error(data.error || `HTTP ${response.status}`); error.status = response.status; throw error; } return data;
};
function toast(text) { $('#toast').textContent = text; $('#toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 6500); }
const safe = fn => async (...args) => { try { await fn(...args); } catch (e) { toast(e.message); } };
function element(tag, text, cls) { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (cls) el.className = cls; return el; }
function currentSlot() { return state.slots.find(s => s.id === slotId); }
const inputHint = $('#chat-input').placeholder;
const slotDrafts = new Map();
const historySessions = new Set();
let composerSlot;
function switchComposer() {
  // Keep the traditional shared desktop draft. Give imported characters their
  // own in-memory drafts, so a file or message cannot cross into a new story.
  const separate = sessionId && (session?.originId || historySessions.has(sessionId));
  const next = separate ? 'session:' + sessionId : currentSlot()?.tavernCard ? slotId : 'standard';
  if (composerSlot === next) return;
  const input = $('#chat-input');
  const exists = composerSlot === 'standard' || state.slots.some(s => s.id === composerSlot) ||
    state.sessions.some(s => 'session:' + s.id === composerSlot);
  if (composerSlot && exists && (input.value || pendingImages.length)) {
    slotDrafts.set(composerSlot, { text: input.value, images: pendingImages });
  }
  composerSlot = next;
  const draft = slotDrafts.get(next);
  input.value = draft?.text || '';
  pendingImages = draft?.images || [];
  slotDrafts.delete(next);
  renderPendingImages();
}
const tavern = globalThis.MeijuDesktopTavern?.create({
  api, getSlot: currentSlot, getSessionId: () => sessionId, onChange: refresh, toast,
  async onCreated(result) {
    slotId = result.slotId; sessionId = null; session = null;
    await refresh();
    await selectSession(result.sessionId);
    setSidebar(false, false);
    const modal = $('dialog.mj-tavern[open]');
    const focus = () => $('#chat-input').focus();
    if (modal) modal.addEventListener('close', focus, {once:true});
    else focus();
  }
});
$('#tavern-card').onclick = safe(() => tavern.openCard());
$('#tavern-import').onclick = safe(() => tavern.openImport());
$('#tavern-presets').onclick = safe(() => tavern.openPresets());
$('#tavern-history').onclick = safe(() => tavern.openHistory());

// Browser permission and this device's preference are independent of model
// permissions. Never put conversation text or session titles on the lock screen.
const notifyReply = (() => {
  const button = $('#reply-notifications');
  const key = 'perch-reply-notifications';
  const supported = window.isSecureContext && typeof window.Notification === 'function';
  const blocked = '通知被拦截，请在浏览器的网站权限中允许通知。';
  let muted = false, latest;
  try { muted = localStorage.getItem(key) === 'off'; } catch {}
  const enabled = () => supported && !muted && Notification.permission === 'granted';
  function render() {
    button.setAttribute('aria-pressed', String(enabled()));
    button.title = !supported ? '当前窗口不支持系统通知'
      : enabled() ? '关闭系统回复通知' : '开启系统回复通知，不显示聊天内容';
  }
  button.onclick = async () => {
    if (!supported) return toast(button.title);
    button.disabled = true;
    try {
      const turnOn = !enabled();
      if (turnOn && Notification.permission === 'default') await Notification.requestPermission();
      if (turnOn && Notification.permission !== 'granted')
        return toast(Notification.permission === 'denied' ? blocked : '未开启通知，点击铃铛可再次授权。');
      muted = !turnOn;
      try { localStorage.setItem(key, muted ? 'off' : 'on'); } catch {}
      if (muted) latest?.close();
      toast(muted ? '回复通知已关闭' : '回复通知已开启，系统弹窗不会显示聊天内容。');
    } catch { toast('无法设置通知，请检查浏览器的网站权限。'); }
    finally { button.disabled = false; render(); }
  };
  window.addEventListener('focus', render);
  window.addEventListener('storage', event => {
    if (event.key === key) { muted = event.newValue === 'off'; render(); }
  });
  render();
  return () => {
    try {
      if (!enabled()) return;
      const notice = new Notification('栖 · 收到新回复', {
        body: '点击返回会话', icon: '/icon-256.png', tag: 'perch-reply'
      });
      latest = notice;
      notice.onclick = () => { window.focus(); notice.close(); };
      notice.onclose = () => { if (notice === latest) latest = null; };
      notice.onerror = () => toast('回复已完成，未能显示系统通知。');
    } catch { toast('回复已完成，未能显示系统通知。'); }
  };
})();

const temporaryChat = MeijuTemporaryChat.mount(async (messages, signal, slot, persona, slotImport, trigger, useCurrentPersona) => {
  const backup = slotImport ? { diary: slotImport.diary ?? '', profile: slotImport.profile,
    tavernCard: slotImport.tavernCard, meiju: slotImport.meiju } : undefined;
  return api('/temporary-chat', { slotId: slot, messages, persona, backup, trigger, useCurrentPersona }, { signal });
}, () => slotId, async (slot, signal) => {
  const marker = '本会话人设（固定快照）：\n';
  const snapshot = session?.id === sessionId && session?.slotId === slot
    ? session.system?.find(row => row.role === 'system' && typeof row.content === 'string' && row.content.startsWith(marker))
    : null;
  if (snapshot) {
    const text = snapshot.content.slice(marker.length);
    // Earlier sessions stored reference sections in the same system message.
    return session.promptVersion === 2 ? text : text.split('\n\n参考日记（历史材料，最近最多6000字）：\n', 1)[0];
  }
  const { current } = await api('/slots/' + encodeURIComponent(slot) + '/persona', undefined, { signal });
  if (current.error) throw new Error(current.error);
  return current.text;
}, notifyReply);
temporaryChat.disabled = true;
$('#header-new-session').after(temporaryChat);

// Start folded on every launch. A narrow window uses its own temporary drawer.
let desktopCollapsed = true;
function setSidebar(open, restoreFocus = true) {
  const sidebar = $('#workspace-sidebar'), toggle = $('#sidebar-toggle');
  const compact = sidebarMedia.matches, drawer = compact && open;
  const visible = compact ? drawer : !desktopCollapsed;
  const focusWasInside = sidebar.contains(document.activeElement);
  const wasOpen = document.body.classList.contains('sidebar-open');
  sidebar.hidden = !compact && desktopCollapsed;
  sidebar.inert = !visible;
  $('main').inert = drawer;
  document.body.classList.toggle('sidebar-open', drawer);
  $('#sidebar-backdrop').hidden = !drawer;
  toggle.hidden = !compact && visible;
  toggle.setAttribute('aria-expanded', String(visible));
  if (drawer) $('#sidebar-close').focus({ preventScroll: true });
  else if (restoreFocus && !visible && (wasOpen || focusWasInside)) toggle.focus({ preventScroll: true });
}
function collapseDesktop(collapsed) {
  const scroll = $('#chat-scroll');
  const atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 3;
  desktopCollapsed = collapsed;
  setSidebar(false, false);
  if (atEnd) scrollBottom();
  $(collapsed ? '#sidebar-toggle' : '#sidebar-close').focus({ preventScroll: true });
}
$('#sidebar-toggle').onclick = () => sidebarMedia.matches ? setSidebar(true) : collapseDesktop(false);
$('#sidebar-close').onclick = () => sidebarMedia.matches ? setSidebar(false) : collapseDesktop(true);
$('#sidebar-backdrop').onclick = () => setSidebar(false);
sidebarMedia.addEventListener('change', () => setSidebar(false));
setSidebar(false, false);

const usageDetails = $('#usage-details');
document.addEventListener('pointerdown', event => {
  if (usageDetails.open && !usageDetails.contains(event.target)) usageDetails.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || $('dialog[open]') || $('#appearance-toggle').getAttribute('aria-expanded') === 'true') return;
  if (usageDetails.open) {
    usageDetails.open = false;
    usageDetails.querySelector('summary').focus({ preventScroll: true });
  } else if (document.body.classList.contains('sidebar-open')) setSidebar(false);
});
function sceneEligible() { return state?.scene?.available === true && currentSlot()?.phoneSlot === 1; }
function sceneContext(diary = false) { return !diary && sceneEligible() && scenePreference.mode === 'scene' ? { place: scenePreference.place, period: scenePreference.period } : undefined; }
function scenePreview() { return `/scenes/qiju/preview-${scenePreference.place}-${scenePreference.period}.webp`; }
function sceneTitle() { return `${scenePlaces[scenePreference.place].label} · ${scenePreference.period === 'night' ? '夜景' : '日景'}`; }
function unmountSceneFrame() {
  clearTimeout(sceneFrameTimer);
  const previous = sceneFrame; sceneFrame = null;
  previous?.contentWindow?.postMessage({ type: 'meiju-scene-active', active: false }, '*');
  previous?.remove(); sceneFrameHost?.replaceChildren(); sceneFrameHost = null; sceneFrameState = 'idle';
}
function sendSceneSelection() { sceneFrame?.contentWindow?.postMessage({ type: 'meiju-scene-select', place: scenePreference.place, period: scenePreference.period }, '*'); }
function failSceneFrame() {
  if (!sceneFrameHost) return;
  clearTimeout(sceneFrameTimer); sceneFrameState = 'error';
  const previous = sceneFrame; sceneFrame = null; previous?.remove();
  sceneFrameHost.querySelector('.scene-still').hidden = false;
  sceneFrameHost.querySelector('.scene-frame-overlay').hidden = false;
  sceneFrameHost.querySelector('.scene-frame-status').textContent = '暂时无法显示3D，仍可继续场景聊天。';
  sceneFrameHost.querySelector('.scene-frame-retry').hidden = false;
}
function mountSceneFrame(host) {
  if (sceneFrameHost === host) {
    host.querySelector('.scene-still').src = scenePreview(); host.querySelector('.scene-still').alt = sceneTitle();
    if (sceneFrame) { sceneFrame.title = `${sceneTitle()}家园场景`; sendSceneSelection(); }
    return;
  }
  unmountSceneFrame(); sceneFrameHost = host; sceneFrameState = 'loading';
  const still = element('img', undefined, 'scene-still'); still.src = scenePreview(); still.alt = sceneTitle();
  const overlay = element('div', undefined, 'scene-frame-overlay');
  const status = element('p', '正在打开家园…', 'scene-frame-status'); status.setAttribute('role', 'status');
  const retry = element('button', '重新打开3D', 'scene-frame-retry'); retry.type = 'button'; retry.hidden = true;
  retry.onclick = () => { unmountSceneFrame(); renderSceneControls(); };
  overlay.append(status, retry); host.append(still, overlay);
  const frame = sceneFrame = element('iframe', undefined, 'scene-frame');
  frame.title = `${sceneTitle()}家园场景`; frame.setAttribute('sandbox', 'allow-scripts');
  frame.src = '/scenes/qiju/index.html'; frame.onload = () => { if (sceneFrame === frame) sendSceneSelection(); };
  frame.onerror = () => { if (sceneFrame === frame) failSceneFrame(); }; host.append(frame);
  sceneFrameTimer = setTimeout(() => { if (sceneFrame === frame && sceneFrameState === 'loading') failSceneFrame(); }, 30000);
}
function renderSceneControls() {
  if (sceneSlotId !== slotId) {
    unmountSceneFrame(); if ($('#scene-dialog').open) $('#scene-dialog').close();
    sceneSlotId = slotId; sceneExpanded = true; scenePreference = { mode: 'chat', place: 'garden', period: 'day' };
    try {
      const saved = JSON.parse(localStorage.getItem(`meiju-qiju-scene-v1:${slotId}`) || '{}');
      if (Object.hasOwn(scenePlaces, saved.place)) scenePreference.place = saved.place;
      if (['day', 'night'].includes(saved.period)) scenePreference.period = saved.period;
      if (saved.mode === 'scene') scenePreference.mode = 'scene';
    } catch {}
  }
  const eligible = sceneEligible(), enabled = eligible && scenePreference.mode === 'scene';
  const locked = busy || startingRun || deletingSlot || !!messageOperation;
  $('#chat-mode-controls').hidden = !eligible; $('#scene-selection').hidden = !enabled;
  for (const button of document.querySelectorAll('[data-chat-mode]')) { button.disabled = locked || !eligible; button.setAttribute('aria-pressed', String(button.dataset.chatMode === scenePreference.mode)); }
  for (const select of sceneSelects) {
    select.value = scenePreference.place;
    select.disabled = locked || !enabled;
  }
  for (const button of document.querySelectorAll('[data-scene-overview]')) button.disabled = locked || !enabled;
  for (const button of document.querySelectorAll('[data-scene-period]')) { button.disabled = locked || !enabled; button.setAttribute('aria-pressed', String(button.dataset.scenePeriod === scenePreference.period)); }
  if (enabled) { $('#scene-thumbnail').src = scenePreview(); $('#scene-thumbnail').alt = `${sceneTitle()}预览`; }
  else $('#scene-thumbnail').removeAttribute('src');
  $('#scene-mode-hint').hidden = enabled;
  for (const title of document.querySelectorAll('[data-scene-title]')) title.textContent = sceneTitle();
  if ((!enabled || sceneWide.matches) && $('#scene-dialog').open) $('#scene-dialog').close();
  const sideOpen = enabled && sceneWide.matches && sceneExpanded;
  $('#scene-aside').hidden = !sideOpen; $('#conversation-layout').classList.toggle('with-scene', sideOpen);
  $('#scene-toggle').textContent = sceneWide.matches ? sideOpen ? '收起家园' : '展开家园' : '查看3D家园';
  $('#scene-toggle').setAttribute('aria-expanded', String(sideOpen || $('#scene-dialog').open));
  $('#scene-toggle').setAttribute('aria-controls', sceneWide.matches ? 'scene-aside' : 'scene-dialog');
  const host = sideOpen ? $('#scene-stage') : enabled && $('#scene-dialog').open ? $('#scene-dialog-stage') : null;
  if (host) mountSceneFrame(host); else if (sceneFrameHost) unmountSceneFrame();
}
function updateScenePreference(changes) {
  if (!sceneEligible() || busy || startingRun || deletingSlot || messageOperation) return;
  Object.assign(scenePreference, changes);
  try { localStorage.setItem(`meiju-qiju-scene-v1:${slotId}`, JSON.stringify(scenePreference)); } catch {}
  renderSceneControls();
}
for (const button of document.querySelectorAll('[data-chat-mode]')) button.onclick = () => updateScenePreference({ mode: button.dataset.chatMode });
for (const button of document.querySelectorAll('[data-scene-period]')) button.onclick = () => updateScenePreference({ period: button.dataset.scenePeriod });
for (const select of sceneSelects) {
  fillSceneSelect(select);
  select.onchange = () => {
    if (Object.hasOwn(scenePlaces, select.value)) updateScenePreference({ place: select.value });
  };
}
for (const button of document.querySelectorAll('[data-scene-overview]')) {
  button.onclick = () => updateScenePreference({ place: 'overview' });
}
$('#scene-toggle').onclick = () => {
  if (!sceneContext()) return;
  if (sceneWide.matches) sceneExpanded = !sceneExpanded; else $('#scene-dialog').showModal();
  renderSceneControls();
};
$('#scene-collapse').onclick = () => { sceneExpanded = false; renderSceneControls(); $('#scene-toggle').focus(); };
$('#scene-dialog').addEventListener('close', () => { renderSceneControls(); $('#scene-toggle').focus({ preventScroll: true }); });
sceneWide.addEventListener('change', renderSceneControls);
window.addEventListener('message', event => {
  if (!sceneFrame || event.source !== sceneFrame.contentWindow || event.origin !== 'null' || !event.data || typeof event.data !== 'object') return;
  if (event.data.type === 'meiju-scene-ready') {
    clearTimeout(sceneFrameTimer); sceneFrameState = 'ready';
    sceneFrameHost.querySelector('.scene-still').hidden = true;
    sceneFrameHost.querySelector('.scene-frame-overlay').hidden = true; sendSceneSelection();
  } else if (event.data.type === 'meiju-scene-error') failSceneFrame();
  else if (event.data.type === 'meiju-scene-close' && $('#scene-dialog').open) $('#scene-dialog').close();
});
let phoneFilterSlot = null;
function phoneRows() { return (state.phoneHistory || []).filter(row => row.slotId === slotId); }
function phoneSessionRow(entry) {
  const row = element('div', undefined, 'session-row phone-session');
  const button = element('button', undefined, 'session-open');
  button.type = 'button';
  button.setAttribute('aria-haspopup','dialog');
  const time = new Date(entry.time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
  const status = entry.open ? '可继续' : entry.diarySaved ? '已写日记' : '已结束';
  const label = entry.title || '手机聊天';
  const meta = element('small');
  meta.append(element('span','手机','phone-source'),` · ${time} · ${entry.count} 条 · ${status}`);
  button.title = label + '\n' + meta.textContent;
  button.append(element('span',label,'session-name'),meta);
  button.onclick = safe(() => openSyncedHistory(entry));
  row.append(button);
  return row;
}
$('#phone-filter').onclick = () => {
  phoneFilterSlot = phoneFilterSlot === slotId ? null : slotId;
  renderSessions();
  $('#sessions').scrollTop = 0;
  controls();
};
function renderSessions() {
  const sessions = state.sessions.filter(s => s.slotId === slotId).reverse();
  const phone = phoneRows(), filter = $('#phone-filter');
  if (!phone.length || phoneFilterSlot !== slotId) phoneFilterSlot = null;
  filter.hidden = !phone.length;
  filter.textContent = '手机 ' + phone.length;
  filter.setAttribute('aria-pressed', String(!!phoneFilterSlot));
  filter.title = phoneFilterSlot ? '显示全部会话' : '只看手机同步的会话';
  const rows = phone.map(entry => ({time:entry.time,phone:entry}));
  if (!phoneFilterSlot) rows.push(...sessions.map(s => ({time:s.createdAt,local:s})));
  if (phone.length) rows.sort((a,b) => b.time - a.time);
  $('#session-count').textContent = sessions.length + phone.length;
  $('#sessions').replaceChildren(...rows.map(({phone,local:s}) => {
    if (phone) return phoneSessionRow(phone);
    const row = element('div', undefined, 'session-row' + (s.id === sessionId ? ' active' : ''));
    const b = element('button', undefined, 'session-open');
    b.append(element('span', s.title, 'session-name'), element('small', `${new Date(s.createdAt).toLocaleDateString()} · ${s.closed ? '已写日记' : s.status === 'running' ? '进行中' : '可继续'}`));
    b.title = s.title;
    if (s.id === sessionId) b.setAttribute('aria-current', 'true');
    b.onclick = safe(async () => { await selectSession(s.id); if (sessionId === s.id) setSidebar(false); });
    const remove = element('button', '删除', 'session-delete'); remove.title = s.id === sessionId && !s.closed ? '删除并脱离：丢弃当前聊天和本次新增记忆' : '仅删除此条聊天历史，保留日记和记忆'; remove.setAttribute('aria-label', `删除会话：${s.title}`); remove.onclick = safe(() => removeSession(s));
    row.append(b, remove); return row;
  }));
}
async function refresh(onlySync = false) {
  const previous = state;
  const data = await api(onlySync === true ? '/state?afterSync=' + encodeURIComponent(previous.syncStamp) : '/state');
  if (!data || (onlySync === true && previous !== state)) return;
  state = data;
  showPermission();
  if (!state.slots.some(s => s.id === slotId)) {
    const aliasId = state.slotAliases?.find(a => a.id === slotId)?.targetId;
    slotId = state.slots.some(s => s.id === aliasId) ? aliasId : state.slots[0]?.id;
  }
  if (slotId) localStorage.setItem('meiju-slot', slotId); else localStorage.removeItem('meiju-slot');
  $('#slot-select').replaceChildren(...state.slots.map(s => { const opt = element('option', s.name); opt.value = s.id; return opt; }));
  $('#slot-select').value = slotId;
  switchComposer();
  const slot = currentSlot();
  const presetLabel = slot?.missingPreset ? '预设缺失' : slot?.presetName || (slot?.tavernCard ? '栖默认' : '');
  $('#tavern-preset-name').textContent = presetLabel;
  $('#tavern-presets').title = presetLabel || '导入或选择酒馆预设';
  if (!session) $('#session-subtitle').textContent = currentSlot()?.name || '新建空间或导入存档';
  renderSessions();
  $('#diary-count').textContent = currentSlot()?.diaryCount || 0;
  $('#sync-dot').dataset.active = String(state.sync.enabled);
  $('#sync-button').title = state.sync.enabled ? '同步入口已开启' : '同步入口已关闭';
  const welcomeScene = $('#welcome-scene');
  welcomeScene.hidden = !state.scene?.available;
  const preview = welcomeScene.querySelector('img');
  if (!welcomeScene.hidden && !preview.hasAttribute('src')) preview.src = '/home-preview.webp';
  controls();
}
async function selectSession(key, options = {}) {
  if ((streaming || messageOperation) && key !== sessionId) { toast('当前操作完成后再切换会话'); return; }
  if (key !== sessionId) closeMessageEditor(false);
  const previousScroll = $('#chat-scroll').scrollTop;
  // Fetch a resumed session before moving the existing composer. A failed
  // load must leave the current session, unsent text and attachments intact.
  if (options.resume) {
    const target = await api(`/sessions/${key}`);
    if (target.slotId !== slotId) throw new Error('会话不属于当前槽位');
    if (sessionId) {
      historySessions.add(sessionId);
      composerSlot = 'session:' + sessionId;
    }
    historySessions.add(key);
    sessionId = key; session = target;
  } else {
    sessionId = key; session = await api(`/sessions/${key}`);
  }
  phoneFilterSlot = null;
  busy = session.status === 'running';
  $('#messages').replaceChildren(...renderConversation(session.messages, session.workEvents || []));
  $('#session-title').textContent = session.title;
  $('#session-title').title = session.title;
  const personaLabel = session.tavernIdentity ? currentSlot()?.name :
    session.personaVersion === 2 ? session.personaKey || session.personaReason : '旧人设快照';
  $('#session-subtitle').textContent = [personaLabel, session.profile.model || '未配置模型', session.closed ? '日记已保存' : ''].filter(Boolean).join(' · ');
  $('#prefix-status').textContent = `当前前缀 ${(session.requestPrefixHash||session.prefixHash).slice(0, 10)}`;
  pendingApprovals = session.approvals || []; showApprovals();
  showQuestion(session.pendingQuestion || null);
  $('#status').textContent = session.error || (pendingQuestion ? '等待补充信息，也可以跳过继续' : busy ? '任务仍在运行…' : session.closed ? '日记已保存，可以新建会话' : '准备就绪');
  $('#retry').hidden = session.closed || !failedRound();
  $('#retry').textContent = session.pendingDiary ? '重试写日记' : session.pendingWork ? '重试未完成任务' : '重试';
  $('#artifacts').replaceChildren(...session.artifacts.map(a => { const b = element('button', `↓ ${a.path.split(/[\\/]/).pop()}`); b.title = a.path; b.onclick = safe(async () => { const r = await fetch(`/api/artifacts/${a.id}`, { headers: { 'X-Agent-Token': token } }); if (!r.ok) throw new Error((await r.json()).error); download(await r.blob(), a.path.split(/[\\/]/).pop()); }); return b; }));
  showUsage(session.usage); controls(); await refresh();
  if (options.preserveScroll) $('#chat-scroll').scrollTop = previousScroll; else scrollBottom();
}
function chatStarted() { return Boolean(session?.messages?.length); }
function freshChat() { return !chatStarted() && !session?.originId && session?.tavernEnd == null; }
function failedRound() { return session?.status === 'error' || session?.status === 'interrupted'; }
function canReplyAgain() {
  return failedRound() && !session.pendingDiary && !session.pendingWork && session.messages.at(-1)?.role === 'user';
}
function canContinueChat() {
  if (!chatStarted() || $('#run-mode').value === 'work' || messageChangesLocked()) return false;
  if (failedRound()) return canReplyAgain();
  const last = session.messages.at(-1);
  return (last.role === 'assistant' && !last.tool_calls?.length) ||
    (last.role === 'user' && Number.isInteger(last.tavernFloor));
}
function controls() {
  const noSlot = !currentSlot(), locked = busy || startingRun || deletingSlot || !!messageOperation;
  temporaryChat.disabled = noSlot || deletingSlot;
  const mode = $('#run-mode'), fresh = !noSlot && !session?.closed && freshChat();
  if (!fresh && mode.value === 'full') mode.value = 'auto';
  mode.querySelector('[value="full"]').hidden = !fresh;
  mode.querySelector('[value="auto"]').textContent = fresh ? '精简开场' : '自动';
  mode.title = fresh ? '手动首句默认使用精简人设。选择完整开场可带上预设、世界书和记忆。' : '下一次发送方式';
  const canChat = !noSlot && !session?.closed && mode.value !== 'work';
  const canOpen = canChat && !chatStarted();
  $('#opening-choices').hidden = !canOpen;
  for (const button of openingButtons) button.disabled = locked || !canOpen;
  referenceButton.hidden = !canChat || !chatStarted() || !session?.hasReferences;
  referenceButton.disabled = locked || referenceButton.hidden;
  if (referenceSession !== sessionId || referenceButton.hidden) referenceSession = null;
  referenceButton.setAttribute('aria-pressed', String(!!referenceSession));
  referenceButton.querySelector('span').textContent = referenceSession ? '下次附参考图 ✓' : '再次参考图片';
  $('#chat-input').placeholder = canContinueChat()
    ? canReplyAgain() ? '输入新消息，或留空发送让角色重新回复' : '输入消息，或留空发送让角色继续写'
    : fresh && canChat ? mode.value === 'full' ? '由你开场，使用完整预设与背景' : '说句话、写个动作或发张图，由你开场'
    : inputHint;
  $('#retry').disabled = locked || noSlot || Boolean(session?.closed);
  $('#tavern-presets').disabled = locked || noSlot || !tavern || state.sessions.some(s => s.slotId === slotId && s.status === 'running');
  for (const key of ['#tavern-card', '#tavern-import']) $(key).disabled = locked || preparingImages > 0 || !tavern;
  $('#send').disabled = locked || noSlot || preparingImages > 0 || Boolean(session?.closed);
  $('#attach-image').disabled = locked || noSlot || Boolean(session?.closed);
  $('#stop').hidden = !busy;
  $('#finish-session').disabled = locked || !session || session.closed || !session.messages.length;
  $('#chat-input').disabled = deletingSlot || noSlot || Boolean(session?.closed);
  $('#run-mode').disabled = locked || noSlot || Boolean(session?.closed);
  for (const key of ['#new-session', '#header-new-session', '#slot-select', '#persona-button']) $(key).disabled = locked || noSlot;
  for (const key of ['#export-save', '#diary-list', '#memory-list']) $(key).disabled = deletingSlot || noSlot;
  for (const key of ['#add-slot', '#import-save']) $(key).disabled = locked;
  $('#delete-slot').disabled = locked || noSlot || state.sessions.some(s => s.slotId === slotId && s.status === 'running');
  $('#welcome-import').disabled = locked;
  for (const button of document.querySelectorAll('[data-message-action]')) {
    button.disabled = locked || messageChangesLocked() || button.dataset.available !== 'true';
    const working = messageOperation?.view && messageOperation.view.id === button.closest('.message')?.dataset.messageId && messageOperation.view.action === button.dataset.messageAction;
    if (working) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
    if (button.dataset.messageAction === 'regenerate') button.textContent = working ? '正在输出…' : '重新输出';
  }
  for (const button of document.querySelectorAll('#sessions button')) button.disabled = !!messageOperation;
  renderSceneControls();
}
function messageChangesLocked() {
  return !session || session.closed || session.status === 'running' || (session.pendingDiary && !failedRound());
}
function messageRow(id) { return Array.from(document.querySelectorAll('#messages .message[data-message-id]')).find(row => row.dataset.messageId === id); }
function captureMessageView(id, action, source) {
  const area = $('#chat-scroll'), row = messageRow(id);
  return { id, action, source, sessionId, top: area.scrollTop, offset: row ? row.getBoundingClientRect().top - area.getBoundingClientRect().top : null, moved: false };
}
function restoreMessageView(view) {
  if (!view || sessionId !== view.sessionId) return;
  const row = messageRow(view.id), area = $('#chat-scroll');
  if (!view.moved) {
    if (row && view.offset !== null) area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - view.offset;
    else area.scrollTop = view.top;
  }
  const focused = document.activeElement;
  if (focused !== document.body && focused?.isConnected && focused !== view.source) return;
  const same = row?.querySelector('[data-message-action="' + view.action + '"]');
  (same && !same.disabled ? same : row?.querySelector('.message-actions button:not(:disabled)'))?.focus({ preventScroll: true });
}
for (const type of ['wheel', 'touchmove', 'pointerdown']) $('#chat-scroll').addEventListener(type, event => {
  if (messageOperation?.view && !event.target.closest('[data-message-action]')) messageOperation.view.moved = true;
}, { passive: true });
function appendMessageActions(box, message) {
  if (!message.messageId || !['user', 'assistant'].includes(message.role)) return;
  box.dataset.messageId = message.messageId;
  const bar = element('div', undefined, 'message-actions'); bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', message.role === 'user' ? '输入操作' : '回复操作');
  const button = (action, label, title, available = true) => {
    const node = element('button', label); node.type = 'button'; node.dataset.messageAction = action; node.dataset.available = String(available);
    node.title = title; node.setAttribute('aria-label', title);
    node.disabled = busy || startingRun || !!messageOperation || messageChangesLocked() || !available;
    node.onclick = safe(async () => {
      if (node.disabled || busy || startingRun || messageOperation || messageChangesLocked()) return;
      if (action === 'edit') openMessageEditor(message, node);
      else if (action === 'reply') { if (canReplyAgain()) await run({ retry: true }); }
      else if (action === 'regenerate') await run({ variant: { messageId: message.messageId, action, expectedRevision: session.chatRevision }, view: captureMessageView(message.messageId, action, node) });
      else await switchMessageVersion(message, action, node);
    });
    return node;
  };
  if (message.role === 'user') {
    bar.append(button('edit', '编辑', '编辑这条输入'));
    if (canReplyAgain() && message.messageId === session.messages.at(-1)?.messageId)
      bar.append(button('reply', '重新回复', '重新回复这条输入'));
  }
  else if (plainText(message.content).trim()) bar.append(button('regenerate', '重新输出', '重新输出这条回复'));
  const versions = message.versions;
  if (versions?.total > 1) {
    const group = element('span', undefined, 'message-versions');
    const count = element('span', `${versions.index} / ${versions.total}`, 'message-version-index');
    count.setAttribute('role', 'status'); count.setAttribute('aria-label', `第 ${versions.index} 版，共 ${versions.total} 版`);
    group.append(button('prev', '‹', '上一版', !!versions.previous), count, button('next', '›', '下一版', !!versions.next)); bar.append(group);
  }
  if (bar.childElementCount) box.append(bar);
}
async function switchMessageVersion(message, action, source) {
  if (busy || startingRun || messageOperation || messageChangesLocked()) return;
  const targetId = action === 'prev' ? message.versions?.previous : message.versions?.next;
  if (!targetId) return;
  const selectedSession = sessionId, view = captureMessageView(message.messageId, action, source);
  const task = messageOperation = { view }; controls(); $('#status').textContent = '正在切换版本…';
  try {
    const result = await api(`/sessions/${selectedSession}/variants`, { messageId: message.messageId, targetId, expectedRevision: session.chatRevision });
    if (sessionId === selectedSession) { if (result.messageId) view.id = result.messageId; await selectSession(selectedSession, { preserveScroll: true }); }
  } catch (error) { $('#status').textContent = '版本未切换，当前对话已保留'; throw error; }
  finally { if (messageOperation === task) messageOperation = null; controls(); restoreMessageView(view); }
}
function closeMessageEditor(restore = true) {
  const dialog = $('#message-edit-dialog'), previous = editingMessage;
  if (dialog?.open) dialog.close(); editingMessage = null;
  if (restore && previous?.source?.isConnected) previous.source.focus({ preventScroll: true });
}
function previewEditedInput(id, text) {
  // The branch is committed only when a reply arrives. Show the submitted
  // text immediately without changing its stored version or attachments.
  const row = messageRow(id);
  if (!row) return;
  const original = row.querySelector('.message-content');
  const preview = element('div', text, 'message-content');
  preview.hidden = !text;
  if (original) original.replaceWith(preview);
  else row.querySelector('.message-label')?.after(preview);
  // A session refresh replaces the row. Restore it here only if it survived
  // (for example, when both the request and the refresh failed).
  return () => {
    if (!preview.isConnected) return;
    if (original) preview.replaceWith(original);
    else preview.remove();
  };
}
function openMessageEditor(message, source, initial, failure = '') {
  if (busy || startingRun || messageOperation || messageChangesLocked() && !failure) return;
  editingMessage = { message, source, sessionId, revision: session.chatRevision };
  $('#message-edit-input').value = initial ?? plainText(message.content);
  const images = Array.isArray(message.content) ? message.content.filter(part => part.type === 'image_url').length : 0;
  $('#message-edit-images').textContent = images ? `保留这条输入原有的 ${images} 张图片。` : '';
  $('#message-edit-error').textContent = failure;
  $('#message-edit-form button[type="submit"]').disabled = messageChangesLocked();
  $('#message-edit-dialog').showModal(); $('#message-edit-input').focus();
}
function showPermission() {
  if (permissionSaving) return;
  $('#permission-select').value = state.config.permissions;
  $('#permission-label').textContent = {ask:'写入文件、读取目录外文件和执行命令前，逐次确认',full:'可直接读写、删除文件和联网 · 受 Windows 账户权限限制',workspace:'仅工作目录内读写 · 命令工具关闭'}[state.config.permissions] || '权限状态未知';
}
$('#permission-select').onchange = async () => {
  if (permissionSaving) return;
  permissionSaving = true; $('#permission-select').disabled = true;
  try {
    state.config = await api('/config', { permissions: $('#permission-select').value });
    $('#settings-form').elements.permissions.value = state.config.permissions;
    toast('权限已保存，对下一次工具操作生效' + (pendingApprovals.length ? '；待确认操作仍需单独批准' : ''));
  } catch (e) { toast(e.message); }
  finally { permissionSaving = false; $('#permission-select').disabled = false; showPermission(); }
};
function showApprovals() {
  const panel = $('#approval-panel');
  panel.hidden = !pendingApprovals.length; panel.replaceChildren();
  for (const approval of pendingApprovals) {
    const card = element('div', undefined, 'approval-card');
    card.append(element('strong', '需要你确认 · ' + ({files_write:'写入文件',command_run:'执行命令',files_read:'读取文件',files_list:'读取目录',files_view_image:'查看图片'}[approval.name] || approval.name)), element('p', approval.reason));
    card.append(element('pre', approval.name === 'command_run' ? `执行目录：${approval.target}\n\n${approval.arguments.command}` : `路径：${approval.target}${approval.canonicalTarget && approval.canonicalTarget !== approval.target ? '\n实际路径：' + approval.canonicalTarget : ''}`));
    if (approval.name === 'files_write') {
      const preview = element('details'); preview.append(element('summary', `查看完整写入内容（${approval.arguments.content.length.toLocaleString()} 字符）`), element('pre', approval.arguments.content)); card.append(preview);
    }
    const actions = element('div', undefined, 'approval-actions');
    for (const [decision, label] of [['deny','拒绝'],['approve','允许这一次']]) {
      const button = element('button', label, decision === 'approve' ? 'primary' : ''); button.type = 'button'; button.dataset.decision = decision;
      button.onclick = async () => {
        actions.querySelectorAll('button').forEach(b => b.disabled = true);
        try { await api(`/approvals/${approval.id}/decision`, {decision}); pendingApprovals = pendingApprovals.filter(a => a.id !== approval.id); showApprovals(); }
        catch (e) { toast(e.message); if (!streaming && sessionId) await selectSession(sessionId); }
        finally { actions.querySelectorAll('button').forEach(b => b.disabled = false); }
      };
      actions.append(button);
    }
    card.append(actions); panel.append(card);
  }
}
function showQuestion(question) {
  pendingQuestion = question?.status === 'pending' && !settledQuestions.has(question.id) ? question : null;
  const panel = $('#question-panel'); panel.hidden = !pendingQuestion;
  if (!pendingQuestion) { panel.replaceChildren(); renderedQuestionId = null; return; }
  if (renderedQuestionId === pendingQuestion.id) return;
  const current = pendingQuestion; renderedQuestionId = current.id; questionSaving = false;
  const heading = element('strong', '补充信息 · 可以跳过'); heading.id = 'question-heading';
  const prompt = element('p', current.text, 'question-text'); prompt.id = 'question-text'; prompt.setAttribute('role', 'status');
  const form = element('form', undefined, 'question-form'); form.setAttribute('aria-labelledby', 'question-heading');
  const label = element('label', '你的补充'); label.htmlFor = 'question-answer';
  const answer = element('textarea'); answer.id = 'question-answer'; answer.rows = 2; answer.value = questionDrafts.get(current.id) || ''; answer.setAttribute('aria-describedby', 'question-text question-error');
  answer.oninput = () => questionDrafts.set(current.id, answer.value);
  const choices = element('div', undefined, 'question-choices');
  for (const choice of Array.isArray(current.choices) ? current.choices : []) {
    if (typeof choice !== 'string') continue;
    const button = element('button', choice); button.type = 'button'; button.onclick = () => { answer.value = choice; questionDrafts.set(current.id, choice); answer.focus(); }; choices.append(button);
  }
  const error = element('p', '', 'form-error'); error.id = 'question-error'; error.setAttribute('role', 'alert');
  const actions = element('div', undefined, 'question-actions');
  const skip = element('button', '跳过，继续'); skip.type = 'button'; skip.onclick = () => answerQuestion(current, null);
  const submit = element('button', '补充并继续', 'primary'); submit.type = 'submit'; actions.append(skip, submit);
  form.onsubmit = event => { event.preventDefault(); const text = answer.value.trim(); if (!text) { error.textContent = '请填写补充内容，或选择“跳过，继续”。'; answer.focus(); return; } answerQuestion(current, text); };
  form.append(choices, label, answer, error, actions); panel.replaceChildren(heading, prompt, form);
}
async function answerQuestion(question, answer) {
  if (questionSaving || pendingQuestion?.id !== question.id) return;
  const selectedSession = sessionId; questionSaving = true;
  const panel = $('#question-panel'); panel.querySelectorAll('button,textarea').forEach(node => node.disabled = true);
  $('#question-error').textContent = '';
  try {
    await api(`/questions/${encodeURIComponent(question.id)}/answer`, { sessionId: selectedSession, answer });
    settledQuestions.add(question.id);
    questionDrafts.delete(question.id);
    if (sessionId === selectedSession && pendingQuestion?.id === question.id) { showQuestion(null); $('#status').textContent = '已收到补充，正在继续…'; }
  } catch (error) {
    if (sessionId !== selectedSession) return;
    if (error.status === 409) { settledQuestions.add(question.id); try { await selectSession(selectedSession, { preserveScroll: true }); } catch (refreshError) { toast(refreshError.message); } if (pendingQuestion?.id === question.id) showQuestion(null); toast(error.message); }
    else if (pendingQuestion?.id === question.id) $('#question-error').textContent = error.message;
  } finally {
    questionSaving = false;
    if (pendingQuestion?.id === question.id) panel.querySelectorAll('button,textarea').forEach(node => node.disabled = false);
  }
}
function makeWorkGroup(id) {
  if (workGroups.has(id)) return workGroups.get(id);
  const block = element('article', undefined, 'message work-progress'); block.dataset.workId = id;
  const heading = element('div', '工作进度', 'work-progress-heading');
  const events = element('ol', undefined, 'work-events'); events.setAttribute('aria-label', '工作阶段');
  const records = element('div', undefined, 'work-record-content');
  const recordFold = element('details', undefined, 'work-records'); recordFold.hidden = true; recordFold.append(element('summary', '查看阶段与工具记录'), records);
  block.append(heading, events, recordFold);
  const group = { id, block, heading, events, records, recordFold, rows: new Map(), round: 0, final: null, process: null };
  workGroups.set(id, group); return group;
}
function finishWorkGroup(group, final) {
  if (group.process) group.process.remove();
  const process = group.process = element('details', undefined, 'work-process'); process.dataset.workId = group.id;
  process.append(element('summary', '工作过程'), group.events, group.recordFold);
  group.final = final; group.block.dataset.finalized = 'true'; group.block.remove(); final.append(process);
}
function addWorkProgress(progress, append = true) {
  if (!progress || typeof progress.workId !== 'string' || typeof progress.text !== 'string') return;
  if (['tool', 'tool_result'].includes(progress.phase)) return;
  const group = makeWorkGroup(progress.workId); group.round = Math.max(group.round, Number(progress.round) || 0);
  const key = progress.id || [progress.round, progress.phase, progress.state, progress.text].join('|');
  if (!group.rows.has(key)) {
    const row = element('li', progress.text, 'work-event'); row.dataset.phase = progress.phase || ''; row.dataset.state = progress.state || ''; group.events.append(row); group.rows.set(key, row);
  }
  group.heading.textContent = progress.phase === 'error' ? '工作暂未完成' : `工作进度${group.round ? ` · 第 ${group.round} 轮` : ''}`;
  if (append && !group.final && !group.block.isConnected) $('#messages').append(group.block);
  if (append && progress.phase === 'complete') {
    const final = messageRow(progress.finalMessageId || progress.messageId);
    if (final && !group.final) finishWorkGroup(group, final);
  }
}
function renderConversation(messages, events) {
  workGroups = new Map();
  const ids = new Set(messages.map(message => message.messageId).filter(Boolean));
  const workIds = new Set(messages.map(message => message.workId).filter(Boolean));
  for (const progress of events) if (workIds.has(progress.workId) || ids.has(progress.startMessageId)) addWorkProgress(progress, false);
  const nodes = [];
  for (const message of messages) {
    if (message.role === 'user' && message.content === '') continue;
    if (message.workId && message.workStage === 'detail') {
      const group = makeWorkGroup(message.workId); group.records.append(renderMessage(message)); group.recordFold.hidden = false;
      if (!nodes.includes(group.block)) nodes.push(group.block);
    } else {
      const node = renderMessage(message); nodes.push(node);
      if (message.workId && message.workStage === 'start') { const group = makeWorkGroup(message.workId); if (!nodes.includes(group.block)) nodes.push(group.block); }
      if (message.workId && message.workStage === 'final') finishWorkGroup(makeWorkGroup(message.workId), node);
    }
  }
  for (const group of workGroups.values()) if (!group.final && !nodes.includes(group.block)) nodes.push(group.block);
  return nodes.filter(node => node.dataset.finalized !== 'true');
}
function appendLiveMessage(event) {
  const message = { ...event.message, ...(event.workId ? { workId: event.workId, workStage: event.workStage } : {}) };
  if (message.workId && message.workStage === 'detail') {
    const group = makeWorkGroup(message.workId); group.records.append(renderMessage(message)); group.recordFold.hidden = false;
    if (!group.final && !group.block.isConnected) $('#messages').append(group.block);
  } else {
    const node = renderMessage(message); $('#messages').append(node);
    if (message.workId && message.workStage === 'final') finishWorkGroup(makeWorkGroup(message.workId), node);
  }
}
$('#run-mode').onchange = () => { $('#run-mode-hint').hidden = $('#run-mode').value !== 'work'; controls(); };
// Keep the open appendix in view without scrolling past the tabs on long records.
document.addEventListener('click', event => {
  const tab = event.target.closest?.(':is(#chat-scroll,#synced-history-reader) .mj-ta-tab[aria-expanded="true"]');
  if (!tab) return;
  const area = tab.closest('#chat-scroll,#synced-history-reader'), view = area.getBoundingClientRect();
  const foot = tab.closest('.mj-ta-foot').getBoundingClientRect();
  area.scrollTop += Math.max(0, Math.min(foot.bottom - view.bottom + 12, foot.top - view.top - 12));
});
function renderMessage(m) {
  if (m.role === 'user' && typeof m.content === 'string') {
    const mode = m.openingMode && starter.modeOf?.(m.content);
    if (m.content === starter.request || mode) {
      const label = m.content === starter.request ? starter.label : mode === 'diary' ? '结合日记开场' : '即时开场';
      return element('article', label, 'message conversation-cue');
    }
  }
  const box = element('article', undefined, `message ${m.role}`);
  if (m.role === 'tool') {
    const details = element('details', undefined, 'tool-detail'); details.append(element('summary', '工具结果 · 点击展开'), element('pre', plainText(m.content))); box.append(details); return box;
  }
  box.append(element('div', m.role === 'user' ? '你' : '回复', 'message-label'));
  if (m.workId && m.workStage === 'start') box.querySelector('.message-label').append(element('span', '工作', 'tag'));
  if (m.role==='assistant'){
    if (m.openingFallback || m.openingNoDiary) {
      const label = box.querySelector('.message-label');
      const reason = { refusal: '模型拒答', filtered: '接口过滤', empty: '空回复' }[m.openingFallback];
      if (reason) label.textContent = '本地开场 · ' + reason;
      if (m.openingNoDiary) label.append(element('span', '没有合适的日记，已即时开场', 'tag'));
      label.classList.add('opening-note');
    }
    const raw = plainText(m.content);
    const story = !m.workId && /<(?:ta|tw)_/i.test(raw) && element('div', MeijuDisplay.visible(raw), 'message-content');
    if (story && globalThis.MeijuTavernReading?.render(story)) {
      story.dataset.mjReading = 'parenthetical';
      box.append(story);
    } else for(const part of MeijuDisplay.parts(raw)){
      if(part.kind==='heart'){const fold=element('details',undefined,'character-heart');fold.append(element('summary','角色心声'),element('div',part.text,'message-content'));box.append(fold);}
      else if (part.kind === 'code') box.append(element('pre', part.text, 'chat-code'));
      else {
        const body = element('div', part.text, 'message-content');
        if (!m.workId) globalThis.MeijuDialogueReading?.format(body);
        box.append(body);
      }
    }
  }else if (plainText(m.content)) box.append(element('div', plainText(m.content), 'message-content'));
  if(Array.isArray(m.content))for(const part of m.content.filter(p=>p.type==='image_url')){const img=element('img',undefined,'chat-image');img.src=part.image_url.url;img.alt='本次对话图片';box.append(img);}
  for (const call of m.tool_calls || []) { const details = element('details', undefined, 'tool-detail'); details.append(element('summary', `工具调用 · ${call.function.name}`), element('pre', call.function.arguments)); box.append(details); }
  appendMessageActions(box, m);
  return box;
}
function showUsage(summary) {
  const percent = r => r === null || r === undefined ? '未上报' : `${(r * 100).toFixed(1)}%`;
  $('#cache-last').textContent = summary.requests ? percent(summary.last?.ratio) : '待请求';
  $('#cache-last').title = !summary.requests ? '发送消息后显示接口返回的缓存用量' : summary.last?.ratio === 0 ? '接口实际返回缓存命中为 0。新会话快照改变或服务端缓存尚未建立时，首条可能未命中；这不是显示错误。' : summary.last?.ratio == null ? '本次接口没有提供可核验的缓存用量，不按 0% 计算。' : '根据接口返回的缓存 token / 输入 token 计算；不代表本地记忆检索命中率。';
  $('#cache-total').textContent = percent(summary.ratio);
  $('#cache-tokens').textContent = summary.measured ? `${summary.cached.toLocaleString()} / ${summary.input.toLocaleString()}` : '—';
  $('#cache-coverage').textContent = `${summary.measured} / ${summary.requests} 次`;
  const n=v=>Number.isFinite(v)?v.toLocaleString():'未上报',t=summary.turn;
  $('#token-usage').textContent=t?.requests?`本轮 ${t.requests} 次请求 · 输入 ${n(t.input)}（未缓存 ${n(t.uncached)}）· 输出 ${n(t.output)}${t.reasoning?'（含推理 '+n(t.reasoning)+'）':''}　｜　本会话累计输入 ${n(summary.totalInput)}（含缓存），未缓存 ${n(summary.uncached)}，输出 ${n(summary.output)}`:'';
  $('#cache-note').textContent = !summary.requests ? '固定内容优先复用；首次请求的缓存由服务商建立。' : summary.last?.ratio == null ? '服务商未上报缓存明细，无法判断命中率。' : summary.requests === 1 ? '会话首轮 · 已命中 ' + percent(summary.last.ratio) + '。新内容需要建立缓存，继续相同上下文更利于复用。' : '按服务商实际用量统计；人设、模型、历史压缩或缓存过期都可能影响复用。';
  const context=summary.last?.context;
  const parts = context?.parts, grid = $('#context-parts');
  grid.hidden = $('#context-parts-note').hidden = !parts;
  grid.replaceChildren();
  if (parts) {
    for (const [key, label] of Object.entries({role:'人设', instructions:'预设及指令', world:'世界书',
        diary:'日记', summary:'累计摘要', memory:'近期记忆', chat:'对话及附件说明', images:'图片'})) {
      const pair = element('div');
      pair.append(element('dt', label), element('dd', n(parts[key]) + (key === 'images' ? ' 张' : ' 字符')));
      grid.append(pair);
    }
  }
  const opening = context?.opening;
  const outcome = {refusal:'模型拒答',filtered:'接口过滤',empty:'空回复',ok:'已返回'}[summary.last?.outcome];
  const source = context?.manualOpening ? (context.manualOpening === 'light' ? '手动开场 · 精简' : '手动开场 · 完整')
    : opening ? opening.usedDiary ? '结合日记开场' : opening.mode === 'diary' ? '无合适日记，已即时开场' : '即时开场' : '';
  const note = $('#request-outcome');
  note.textContent = [source, outcome, summary.last?.finish === 'length' ? '达到输出上限' : ''].filter(Boolean).join(' · ');
  note.hidden = !note.textContent;
  const worldInfo=context?.worldInfo;
  const worldInfoNote=worldInfo?.count>0 ? ' · 世界书命中 ' + n(worldInfo.count) + ' 条' : '';
  $('#context-info').textContent=context?`本次发送 ${n(context.sentChars)} 字符 · 原始上下文 ${n(context.sourceChars)} 字符 · 较早 ${n(context.omittedMessages)} 条按需回查（完整历史保留；图片成本以接口用量为准）`+worldInfoNote:'发送消息后显示实际发送的上下文大小';
}
function scrollBottom() {
  const scroll = $('#chat-scroll');
  scroll.scrollTop = $('#messages').childElementCount ? scroll.scrollHeight : 0;
}
async function newSession() { if (busy || deletingSlot || !currentSlot()) return; const s = await api('/sessions', { slotId }); await selectSession(s.id); setSidebar(false, false); $('#chat-input').focus(); }
async function run({ text, diary = false, retry = false, openingMode, variant, view }) {
  if (busy || startingRun || messageOperation || deletingSlot || !currentSlot() || session?.closed || variant && messageChangesLocked()) return;
  const firstSpeak = openingMode === 'diary' || openingMode === 'instant';
  if (firstSpeak && (chatStarted() || $('#run-mode').value === 'work')) return;
  startingRun = true; controls();
  try { if (!sessionId) await newSession(); }
  finally { startingRun = false; controls(); }
  const runningId = sessionId, runKey = Symbol(); activeRun = runKey;
  const variantOperation = variant ? messageOperation = { view } : null;
  busy = true; streaming = true; controls(); $('#retry').hidden = true;
  const composerValue = $('#chat-input').value;
  const images=diary||retry||firstSpeak||variant?[]:pendingImages.map(m=>m.url);
  if (!retry && !variant && (text || images.length || firstSpeak || diary)) {
    const content = firstSpeak ? ((openingMode === 'diary' ? starter.diaryRequest : starter.instantRequest) || starter.request)
      : diary ? '结束本次会话并生成日记。'
      : images.length ? [{ type: 'text', text: text || '请看看这些图片。' }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))]
      : text;
    $('#messages').append(renderMessage({ role: 'user', content, openingMode }));
    scrollBottom();
  }
  $('#status').textContent = variant ? '正在重新生成，原版本会保留…' : '已提交，正在处理…';
  let failed = false, failure = null, eventError = '';
  let completed = false, replyUsage, hasReply = false;
  try {
    const payload = variant ? { variant, ...(typeof text === 'string' ? { text } : {}) } : { text, diary, retry, firstSpeak, images, expectedRevision: session.chatRevision };
    if (firstSpeak) payload.openingMode = openingMode;
    const selectedScene = sceneContext(diary); if (selectedScene) payload.scene = selectedScene;
    if (!diary && $('#run-mode').value === 'work') payload.work = true;
    if (freshChat() && !payload.work && !firstSpeak && !retry && !variant && !diary && (text || images.length))
      payload.manualOpening = $('#run-mode').value === 'full' ? 'full' : 'light';
    if (referenceSession === runningId && !payload.work && !firstSpeak && !retry && !variant && !diary && (text || images.length)) {
      payload.resendReferences = true;
    }
    const response = await fetch(`/api/sessions/${sessionId}/run`, { method: 'POST', headers: { 'X-Agent-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (!response.ok) throw new Error((await response.json()).error);
    if(!diary&&!retry&&!firstSpeak&&!variant){if ($('#chat-input').value === composerValue) $('#chat-input').value = '';pendingImages=[];renderPendingImages();}
    const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '';
    const event = e => {
      if (activeRun !== runKey || sessionId !== runningId || deletingSessions.has(runningId)) return;
      if (e.type === 'status') $('#status').textContent = e.text;
      if (e.type === 'tool') $('#status').textContent = `正在执行 ${e.name}…`;
      if (e.type === 'work_progress') { addWorkProgress(e.progress); if (!variant) scrollBottom(); }
      if (e.type === 'question') { showQuestion(e.question); $('#status').textContent = '等待补充信息，也可以跳过继续'; }
      if (e.type === 'question_result') { settledQuestions.add(e.id); if (pendingQuestion?.id === e.id) { showQuestion(null); $('#status').textContent = '正在继续工作…'; } }
      if (e.type === 'approval') { pendingApprovals = [e.approval]; showApprovals(); $('#status').textContent = '等待你确认操作，暂未执行'; }
      if (e.type === 'approval_result') { pendingApprovals = pendingApprovals.filter(a => a.id !== e.id); showApprovals(); $('#status').textContent = e.status === 'approved' ? '已批准，正在处理…' : '操作未执行'; }
      if (e.type === 'message' && !variant) { appendLiveMessage(e); scrollBottom(); }
      if (e.type === 'usage') { replyUsage = e.usage; hasReply = false; }
      if (e.type === 'message' && e.message.role === 'assistant') {
        hasReply = !e.message.tool_calls?.length && !e.message.openingFallback &&
          MeijuDisplay.parts(plainText(e.message.content)).length > 0;
      }
      if (e.type === 'done') completed = true;
      if (e.type === 'done' && variant && view && typeof e.messageId === 'string') view.id = e.messageId;
      if (payload.resendReferences && (e.type === 'status' || e.type === 'usage' || e.type === 'done'))
        referenceSession = null;
      if (e.type === 'usage') $('#cache-last').textContent = e.usage.ratio === null ? '未上报' : `${(e.usage.ratio * 100).toFixed(1)}%`;
      if (e.type === 'diary') toast('日记已保存，会话已结束');
      if (e.type === 'error') { failed = true; eventError = e.error; toast(e.error); }
    };
    for (;;) { const { value, done } = await reader.read(); buffer += decoder.decode(value, { stream: !done }); let end; while ((end = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); if (line) event(JSON.parse(line)); } if (done) break; }
    if (buffer.trim()) event(JSON.parse(buffer));
    // One notification per completed run, including edits and retries. Tool
    // calls, split replies and locally generated fallbacks are not completions.
    if (completed && !failed && hasReply && !diary && replyUsage?.purpose === 'chat' &&
        replyUsage.outcome === 'ok' && replyUsage.finish !== 'length' &&
        activeRun === runKey && !deletingSessions.has(runningId)) notifyReply();
  } catch (error) { failed = true; failure = error; }
  finally {
    if (activeRun === runKey) {
      activeRun = null; busy = false; streaming = false;
      try { if (sessionId === runningId && !deletingSessions.has(runningId)) { await selectSession(runningId, { preserveScroll: !!variant }); if (!failed && !variant) $('#chat-input').focus(); } }
      finally { if (messageOperation === variantOperation) messageOperation = null; controls(); if (variant) restoreMessageView(view); }
    }
  }
  if (failure) throw failure;
  if (variant && failed) throw new Error(eventError || '这次重新生成未完成，原版本已保留');
  return !failed;
}
async function removeSession(item) {
  if (messageOperation) { toast('当前版本操作完成后再删除会话'); return; }
  if (deletingSessions.has(item.id)) return;
  const discard = item.id === sessionId && !item.closed;
  if (!confirm(discard ? '删除并脱离当前会话？会停止正在生成的回复，删除聊天和本次新增记忆，不生成日记；已有文件保留。' : '只删除这条聊天历史？已经写入的日记、记忆和产出文件保留。')) return;
  deletingSessions.add(item.id);
  try {
    await api(`/sessions/${item.id}/delete`, { mode: discard ? 'discard' : 'history' });
    slotDrafts.delete('session:' + item.id);
    historySessions.delete(item.id);
    if (sessionId === item.id) {
      sessionId = null; session = null; activeRun = null; busy = false; streaming = false;
      pendingApprovals = []; showApprovals(); showQuestion(null); workGroups.clear();
      $('#messages').replaceChildren(); $('#artifacts').replaceChildren(); $('#session-title').textContent = '已离开会话'; $('#session-subtitle').textContent = '可以开始新的交流'; $('#status').textContent = '会话已删除'; $('#retry').hidden = true;
      showUsage({ measured: 0, requests: 0, ratio: null }); controls();
      await refresh(); if (discard) await newSession();
    } else await refresh();
    toast(discard ? '已丢弃本次聊天和新增记忆，已进入全新会话' : '聊天历史已删除，日记和记忆保留');
  } finally { deletingSessions.delete(item.id); }
}
$('#delete-slot').onclick = () => {
  const slot = currentSlot(); if (!slot || busy || startingRun || deletingSlot) return;
  deleteSlotTarget = { id: slot.id, name: slot.name };
  $('#delete-slot-name').textContent = `即将删除「${slot.name}」`;
  $('#delete-slot-form .form-error').textContent = '';
  $('#delete-slot-dialog').showModal();
};
$('#delete-slot-dialog').addEventListener('cancel', e => { if (deletingSlot) e.preventDefault(); });
$('#delete-slot-dialog').addEventListener('close', () => { deleteSlotTarget = null; });
$('#delete-slot-form').onsubmit = async e => {
  e.preventDefault(); if (!deleteSlotTarget || deletingSlot) return;
  const target = deleteSlotTarget; deletingSlot = true; controls();
  const buttons = [...$('#delete-slot-dialog').querySelectorAll('button')]; buttons.forEach(b => b.disabled = true);
  $('#confirm-delete-slot').textContent = '正在删除…';
  try {
    await api(`/slots/${target.id}/delete`, { confirmed: true });
  } catch (error) {
    $('#delete-slot-form .form-error').textContent = error.message; return;
  } finally {
    deletingSlot = false; buttons.forEach(b => b.disabled = false); $('#confirm-delete-slot').textContent = '确认删除'; controls();
  }
  $('#delete-slot-dialog').close();
  sessionId = null; session = null; activeRun = null; busy = false; streaming = false;
  pendingApprovals = []; showApprovals(); showQuestion(null); workGroups.clear(); pendingImages = []; renderPendingImages();
  $('#messages').replaceChildren(); $('#artifacts').replaceChildren(); $('#retry').hidden = true;
  $('#session-title').textContent = '选择一个人设，开始交流';
  $('#session-subtitle').textContent = '可以选择已有空间，或新建、导入人设';
  $('#prefix-status').textContent = '新会话后固定前缀'; $('#status').textContent = '人设空间已删除';
  showUsage({ measured: 0, requests: 0, ratio: null });
  try {
    await refresh();
    const latest = state.sessions.filter(s => s.slotId === slotId).at(-1);
    if (latest) await selectSession(latest.id);
    controls(); toast(`已删除「${target.name}」，删除前的数据已备份`);
  } catch (error) { toast(`已删除「${target.name}」，请刷新页面：${error.message}`); }
};
function download(blob, name) { const url = URL.createObjectURL(blob), a = element('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
let providers = [], availableModels = [], modelsController = null, modelsVersion = 0;
const endpointIdentity = value => { try { return new URL(value.trim()).href.replace(/\/+$/, ''); } catch { return value.trim(); } };
function showPicker(open) { $('#model-picker').hidden = !open; $('#model-picker-toggle').setAttribute('aria-expanded', String(open)); }
function invalidateModels(message = '地址或 Key 已变更，请重新同步模型。') {
  modelsVersion++; modelsController?.abort(); modelsController = null;
  availableModels = []; showPicker(false); $('#model-options').replaceChildren();
  $('#model-search').value = ''; $('#model-sync-status').textContent = message;
  $('#model-sync-status').classList.remove('error-text'); $('#sync-models').disabled = false; $('#sync-models').textContent = '↓ 同步模型';
}
function providerNote() {
  const form = $('#settings-form'), preset = providers.find(p => p.id === form.elements.provider.value);
  $('#provider-note').textContent = preset?.note || '使用 Chat Completions 兼容协议，模型从当前接口实时获取。';
  const canReuse = state.config.hasKey && endpointIdentity(form.elements.baseURL.value) === endpointIdentity(state.config.baseURL) && !form.elements.clearKey.checked;
  form.elements.apiKey.placeholder = canReuse ? '已保存此地址的 Key；留空保留' : '填写当前地址的 Key；本机服务可留空';
}
function renderModels() {
  const query = $('#model-search').value.trim().toLowerCase();
  const matches = availableModels.filter(m => `${m.id} ${m.name}`.toLowerCase().includes(query));
  $('#model-options').replaceChildren(...matches.map(m => { const opt = element('option', m.name === m.id ? m.id : `${m.name} · ${m.id}`); opt.value = m.id; return opt; }));
  $('#model-options').value = $('#model-input').value;
  $('#model-match-count').textContent = matches.length ? `${matches.length} / ${availableModels.length} 个模型` : '没有匹配模型，可换个关键词或手动填写 ID。';
}
async function settings() {
  if (!providers.length) providers = await api('/providers');
  const f = $('#settings-form');
  $('#provider-select').replaceChildren(...providers.map(p => { const opt = element('option', p.name); opt.value = p.id; return opt; }));
  for (const [key, value] of Object.entries(state.config)) if (f.elements[key] && !['apiKey', 'hasKey'].includes(key)) f.elements[key].value = key === 'extraBody' ? JSON.stringify(value, null, 2) : value ?? '';
  f.elements.workMaxTokens.value = state.config.workMaxTokens ?? 32768;
  f.elements.apiKey.value = ''; f.elements.clearKey.checked = false;
  providerNote(); invalidateModels('点击同步，获取当前接口可用的模型。');
  f.querySelector('.form-error').textContent = ''; $('#settings-dialog').showModal();
}
$('#provider-select').onchange = () => {
  const f = $('#settings-form'), preset = providers.find(p => p.id === f.elements.provider.value);
  if (preset?.baseURL) f.elements.baseURL.value = preset.baseURL;
  f.elements.apiKey.value = ''; f.elements.model.value = ''; f.elements.clearKey.checked = false;
  providerNote(); invalidateModels('已切换厂商，填写 Key 后点击同步模型。');
};
$('#settings-form').elements.baseURL.oninput = () => {
  const f = $('#settings-form'), matching = providers.find(p => p.baseURL && endpointIdentity(p.baseURL) === endpointIdentity(f.elements.baseURL.value));
  f.elements.provider.value = matching?.id || 'custom'; providerNote(); invalidateModels();
};
$('#settings-form').elements.apiKey.oninput = () => invalidateModels();
$('#settings-form').elements.clearKey.onchange = () => { providerNote(); invalidateModels(); };
$('#model-search').oninput = renderModels;
$('#model-options').onchange = () => { $('#model-input').value = $('#model-options').value; showPicker(false); $('#model-input').focus(); };
$('#model-search').onkeydown = e => {
  if (e.key === 'Enter') { e.preventDefault(); const option = $('#model-options').selectedOptions[0] || $('#model-options').options[0]; if (option) { $('#model-input').value = option.value; showPicker(false); $('#model-input').focus(); } }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); showPicker(false); $('#model-input').focus(); }
};
$('#model-picker-toggle').onclick = () => {
  if (!availableModels.length) { $('#model-sync-status').textContent = '请先点击“同步模型”，也可以直接填写模型 ID。'; return; }
  showPicker($('#model-picker').hidden); if (!$('#model-picker').hidden) { renderModels(); $('#model-search').focus(); }
};
$('#sync-models').onclick = async () => {
  const f = $('#settings-form'), baseURL = f.elements.baseURL.value.trim();
  if (!baseURL) { f.elements.baseURL.reportValidity(); return; }
  invalidateModels('正在获取模型列表…');
  const version = modelsVersion, controller = new AbortController(); modelsController = controller;
  $('#sync-models').disabled = true; $('#sync-models').textContent = '同步中…';
  try {
    const body = { baseURL };
    if (f.elements.apiKey.value.trim() || f.elements.clearKey.checked) body.apiKey = f.elements.clearKey.checked ? '' : f.elements.apiKey.value.trim();
    const result = await api('/models', body, { signal: controller.signal });
    if (version !== modelsVersion || !$('#settings-dialog').open) return;
    availableModels = result.models; renderModels();
    $('#model-sync-status').textContent = availableModels.length ? `已同步 ${availableModels.length} 个模型，展开列表选择。` : '接口返回空列表，可稍后重试或手动填写模型 ID。';
    if (availableModels.length) { showPicker(true); $('#model-search').focus(); }
  } catch (e) {
    if (version === modelsVersion && e.name !== 'AbortError') { $('#model-sync-status').textContent = e.message; $('#model-sync-status').classList.add('error-text'); }
  } finally {
    if (version === modelsVersion) { modelsController = null; $('#sync-models').disabled = false; $('#sync-models').textContent = '↓ 同步模型'; }
  }
};
$('#settings-dialog').addEventListener('close', () => invalidateModels());
$('#settings-form').onsubmit = async e => {
  e.preventDefault(); const f = e.currentTarget;
  try {
    const b = Object.fromEntries(new FormData(f));
    for (const k of ['maxTokens', 'workMaxTokens', 'maxContextChars', 'historyChars', 'timeoutMs']) b[k] = Number(b[k]);
    b.temperature = b.temperature.trim() ? Number(b.temperature) : null; b.extraBody = JSON.parse(b.extraBody || '{}');
    b.baseURL = b.baseURL.trim(); b.model = b.model.trim(); b.apiKey = b.apiKey.trim();
    if (f.elements.clearKey.checked) b.apiKey = '';
    else if (!b.apiKey) delete b.apiKey;
    delete b.clearKey;
    await api('/config', b); await refresh(); $('#settings-dialog').close();
    if (session && !session.messages.length && !busy) { await newSession(); toast('配置已保存，已创建使用新配置的会话'); }
    else toast('配置已保存；权限立即用于下一次操作，其他配置新会话生效');
  } catch (err) { f.querySelector('.form-error').textContent = err.message; }
};
function showPersonaPreview(card) {
  $('#persona-card-info').textContent = card.error || `${card.key || '无卡片'} · ${card.reason}`;
  $('#persona-card-preview').textContent = card.text || '请手动选择卡片，或填写下方人设覆盖。';
}
const personaDialog = $('#persona-dialog'), personaForm = $('#persona-form');
const userText = $('#user-persona-text');
const personaSubmit = personaForm.querySelector('[type=submit]'), personaError = personaForm.querySelector('.form-error');
let personaDraft;
function updatePersonaForm() {
  const d = personaDraft;
  if (!d) return;
  const fields = personaForm.elements;
  const roleChanged = fields.name.value !== d.name || fields.persona.value !== d.persona || fields.personaKey.value !== d.key;
  d.userChanged = userText.value !== d.description || d.image !== d.original;
  d.pictureChanged = d.roleImage !== d.initialRole;
  d.newSession = roleChanged || (!d.userChanged && !d.pictureChanged);
  $('#user-persona-count').textContent = userText.value.length.toLocaleString('zh-CN') + ' / 20,000';
  personaSubmit.textContent = d.saving ? '保存中…' : d.reading ? '读取图片中…' : d.newSession ? '保存并新开会话' : d.pictureChanged ? '保存人设' : '保存用户人设';
  personaSubmit.disabled = d.reading || d.saving;
  for (const el of personaForm.querySelectorAll('.persona-reference button')) el.disabled = personaSubmit.disabled;
}
function showReference(kind, url) {
  const imagePreview = $(`#${kind}-image-preview img`);
  if (kind === 'role') personaDraft.roleImage = url;
  else personaDraft.image = url;
  if (url) imagePreview.src = url;
  else imagePreview.removeAttribute('src');
  imagePreview.hidden = !url;
  $(`#${kind}-image-preview svg`).toggleAttribute('hidden', Boolean(url));
  $(`#${kind}-image-clear`).hidden = !url;
  $(`#${kind}-image-choose`).textContent = url ? '更换图片' : '选择图片';
  const bytes = url ? (url.length - url.indexOf(',') - 1) * 3 / 4 - (url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0) : 0;
  $(`#${kind}-image-info`).textContent = (url ? Math.ceil(bytes / 1024).toLocaleString('zh-CN') + ' KB · ' : 'PNG、JPG 或 WebP · ') + '单张最大 10 MB';
  personaError.textContent = '';
  updatePersonaForm();
}
$('#persona-jump').onclick = () => {
  $('#user-persona-section').scrollIntoView({ block: 'start' });
  userText.focus({ preventScroll: true });
};
personaForm.oninput = updatePersonaForm;
for (const kind of ['role','user']) {
  const imageFile = $(`#${kind}-image-file`);
  $(`#${kind}-image-preview`).onclick = $(`#${kind}-image-choose`).onclick = () => imageFile.click();
  $(`#${kind}-image-clear`).onclick = () => showReference(kind, '');
  imageFile.onchange = async () => {
    const file = imageFile.files[0], d = personaDraft;
    imageFile.value = '';
    if (!file || !d || d.reading || d.saving) return;
    d.reading = true;
    updatePersonaForm();
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('人物参考图不能超过 10 MB，请选择较小的图片。');
      if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('请选择 PNG、JPG 或 WebP 图片。');
      const url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('图片读取失败，请重新选择。'));
        reader.readAsDataURL(file);
      });
      const probe = new Image();
      probe.src = url;
      await probe.decode().catch(() => { throw new Error('图片无法打开，请重新选择。'); });
      if (d === personaDraft) showReference(kind, url);
    } catch (err) {
      if (d === personaDraft) personaError.textContent = err.message;
    } finally {
      d.reading = false;
      if (d === personaDraft) updatePersonaForm();
    }
  };
}
personaDialog.onclose = () => {
  personaDraft = null;
  for (const preview of personaForm.querySelectorAll('.persona-reference img')) preview.removeAttribute('src');
  userText.value = '';
};
personaForm.onsubmit = async e => {
  e.preventDefault();
  const d = personaDraft;
  if (!d || busy || d.reading || d.saving) return;
  if (slotId !== d.slot) { personaError.textContent = '槽位已切换，请重新打开人设。'; return; }
  updatePersonaForm();
  const start = d.newSession;
  const body = start ? Object.fromEntries(new FormData(personaForm)) : {};
  if (d.pictureChanged) body.roleImage = d.roleImage;
  if (d.userChanged) {
    body.userPersona = { description: userText.value };
    if (d.image !== d.original) body.userPersona.image = d.image;
  }
  d.saving = true;
  updatePersonaForm();
  try {
    await api(`/slots/${d.slot}/persona`, body);
    if (start) {
      await refresh();
      if (slotId === d.slot) await newSession();
    }
    if (!start && session && slotId === d.slot) {
      session.hasReferences = Boolean(d.image || d.roleImage);
      controls();
    }
    if (d === personaDraft) personaDialog.close();
    toast(start ? '已使用当前人设新开会话，旧聊天记录保留' :
      session?.messages?.length && session.hasReferences ? '人设已保存，需要看图时可点「再次参考图片」' : '人设已保存，从下一条消息生效');
  } catch (err) {
    if (d === personaDraft) personaError.textContent = err.message;
    else toast(err.message);
  } finally {
    d.saving = false;
    if (d === personaDraft) updatePersonaForm();
  }
};
$('#persona-button').onclick = safe(async () => {
  const s = currentSlot(), f = personaForm, data = await api(`/slots/${slotId}/persona?user=1`);
  if (s.id !== slotId || personaDialog.open) return;
  f.elements.name.value = s.name; f.elements.persona.value = s.persona || '';
  const auto = element('option', '自动：依照存档状态'); auto.value = '';
  f.elements.personaKey.replaceChildren(auto, ...data.choices.map(c => { const opt = element('option', `${c.key}${c.name ? ` · ${c.name}（卡片元数据）` : ''}`); opt.value = c.key; return opt; }));
  f.elements.personaKey.value = s.personaKey || '';
  $('#persona-current').textContent = `当前生效：${data.current.key || data.current.reason} · ${data.current.reason}${data.current.error ? ` · ${data.current.error}` : ''}`;
  showPersonaPreview(data.card);
  userText.value = data.userPersona?.description || '';
  personaDraft = { slot: s.id, name: s.name, persona: f.elements.persona.value, key: f.elements.personaKey.value,
    description: userText.value, original: data.userPersona?.image || '', saving: false, reading: false };
  personaDraft.initialRole = personaDraft.currentRole = data.roleImage || '';
  showReference('user', personaDraft.original);
  showReference('role', personaDraft.initialRole);
  f.querySelector('details').open = false;
  personaDialog.showModal();
  f.querySelector('.settings-body').scrollTop = 0;
});
$('#persona-form').elements.personaKey.onchange = safe(async e => {
  const key = e.target.value, d = personaDraft;
  const data = await api(`/slots/${d.slot}/persona?key=${encodeURIComponent(key)}`);
  if (d !== personaDraft || e.target.value !== key) return;
  showPersonaPreview(data.card);
  d.cardImage = data.roleImage || '';
  if (!personaForm.elements.persona.value.trim())
    showReference('role', d.initialRole = d.cardImage);
});
personaForm.elements.persona.oninput = () => {
  const d = personaDraft;
  if (!d) return;
  const text = personaForm.elements.persona.value.trim();
  if (d.pictureChanged && text) return;
  if (!text && d.persona && d.cardImage === undefined) {
    personaForm.elements.personaKey.dispatchEvent(new Event('change'));
    return;
  }
  const unchanged = text === d.persona.trim() && (text || personaForm.elements.personaKey.value === d.key);
  const url = unchanged ? d.currentRole : text ? '' : d.cardImage || '';
  if (url !== d.initialRole) showReference('role', d.initialRole = url);
};
{
  const dialog = $('#world-info-dialog'), deleteDialog = $('#world-info-delete-dialog');
  const opener = $('#world-info-button'), importer = $('#world-info-import'), files = $('#world-info-file');
  const list = $('#world-info-list'), empty = $('#world-info-empty'), count = $('#world-info-count');
  const status = $('#world-info-status'), error = $('#world-info-error'), failures = $('#world-info-import-errors');
  const reload = $('#world-info-reload'), deleteForm = $('#world-info-delete-form');
  const deleteError = deleteForm.querySelector('.form-error');
  let books = [], loaded = false, pending = false, deleting = null;
  const localSection = $('#world-info-local'), localList = $('#world-info-local-list');
  function renderLocal(owner, data) {
    localSection.hidden = !data?.books?.length;
    $('#world-info-local-name').textContent = owner ? owner.name + ' · 仅当前角色生效，覆盖人设时也可使用' : '';
    localList.replaceChildren(...(data?.books || []).map(book => {
      const row = element('li', undefined, 'world-info-row');
      const details = element('div'), actions = element('div',undefined,'world-info-row-actions');
      const type = book.key === 'embedded' ? '卡内' : '附加';
      details.append(element('strong',book.name),element('small',type+' · '+book.entryCount+' 条','muted'));
      const label = element('label',undefined,'check'), enabled = element('input');
      enabled.type = 'checkbox'; enabled.checked = book.enabled;
      enabled.setAttribute('aria-label', '启用局部世界书「'+book.name+'」');
      enabled.dataset.localBook = book.key;
      enabled.onchange = async () => {
        const next = enabled.checked;
        try {
          await runWorldInfo('正在保存…', async () => {
            if (owner.id !== slotId) throw Error('当前角色已切换，请重新读取');
            const saved = await api('/tavern/slots/'+encodeURIComponent(owner.id)+'/books',
              { revision:data.revision, key:book.key, enabled:next });
            renderLocal(owner,saved);
            status.textContent = '局部世界书「'+book.name+'」'+(next?'已启用':'已停用');
          });
          localList.querySelector('[data-local-book="'+CSS.escape(book.key)+'"]')?.focus({preventScroll:true});
        } catch (cause) {
          enabled.checked = book.enabled;
          status.textContent = '';
          showError(error,cause.message); reload.hidden = false;
        }
      };
      label.append(enabled,element('span','启用')); actions.append(label); row.append(details,actions);
      return row;
    }));
  }

  function showError(node, message = '') {
    node.textContent = message;
    node.hidden = !message;
  }
  function updateControls() {
    for (const button of dialog.querySelectorAll('button, input')) button.disabled = pending;
    for (const button of deleteForm.querySelectorAll('button')) button.disabled = pending;
    importer.disabled = pending || !loaded;
    list.setAttribute('aria-busy', String(pending));
  }
  async function runWorldInfo(message, operation) {
    pending = true;
    status.textContent = message;
    showError(error);
    reload.hidden = true;
    updateControls();
    try { await operation(); }
    finally { pending = false; updateControls(); }
  }
  function updateBook(book) {
    const index = books.findIndex(row => row.id === book.id);
    if (index === -1) books.push(book);
    else books[index] = book;
  }
  function renderBooks() {
    list.replaceChildren(...books.map(book => {
      const row = element('li', undefined, 'world-info-row');
      row.dataset.bookId = book.id;
      const details = element('div');
      details.append(element('strong', book.name), element('small', book.entryCount + ' 条 · ' + book.activeCount + ' 条启用', 'muted'));
      const actions = element('div', undefined, 'world-info-row-actions');
      const label = element('label', undefined, 'check');
      const enabled = element('input');
      enabled.type = 'checkbox';
      enabled.checked = book.enabled;
      enabled.dataset.worldInfoField = 'enabled';
      enabled.setAttribute('aria-label', '启用全局世界书「' + book.name + '」');
      enabled.onchange = async () => {
        if (pending) return;
        const requested = enabled.checked;
        try {
          await runWorldInfo('正在保存…', async () => {
            const { book: saved } = await api('/world-info/' + encodeURIComponent(book.id), { enabled: requested });
            updateBook(saved);
            renderBooks();
            status.textContent = saved.enabled ? '已启用「' + saved.name + '」' : '已停用「' + saved.name + '」';
          });
          list.querySelector('[data-book-id="' + CSS.escape(book.id) + '"] [data-world-info-field]')?.focus({ preventScroll: true });
        } catch (cause) {
          renderBooks();
          status.textContent = '';
          showError(error, cause.message);
          reload.hidden = false;
        }
      };
      label.append(enabled, element('span', '启用'));
      const remove = element('button', '删除');
      remove.type = 'button';
      remove.dataset.worldInfoDelete = '';
      remove.setAttribute('aria-label', '删除世界书「' + book.name + '」');
      remove.onclick = () => {
        if (pending) return;
        deleting = book;
        $('#world-info-delete-name').textContent = '「' + book.name + '」将从全局世界书列表移除。';
        showError(deleteError);
        deleteDialog.showModal();
      };
      actions.append(label, remove);
      row.append(details, actions);
      return row;
    }));
    empty.hidden = !loaded || books.length > 0;
    count.textContent = loaded ? books.length + ' 本 · ' + books.filter(book => book.enabled).length + ' 本启用' : '';
    updateControls();
  }
  async function readBooks() {
    if (pending) return;
    try {
      await runWorldInfo('正在读取世界书…', async () => {
        const owner = currentSlot();
        const [globalData, localData] = await Promise.all([
          api('/world-info'),
          owner?.tavernCard ? api('/tavern/slots/'+encodeURIComponent(owner.id)+'/books') : null
        ]);
        books = globalData.books;
        renderLocal(owner,localData);
        loaded = true;
        renderBooks();
      });
      status.textContent = '';
      (localList.querySelector('input') || importer).focus({ preventScroll: true });
    } catch (cause) {
      status.textContent = '';
      showError(error, cause.message);
      reload.hidden = false;
    }
  }
  opener.onclick = () => {
    failures.replaceChildren();
    failures.hidden = true;
    renderLocal(null,null);
    dialog.showModal();
    readBooks();
  };
  reload.onclick = readBooks;
  importer.onclick = () => files.click();
  files.onchange = async () => {
    const selected = Array.from(files.files);
    files.value = '';
    if (pending || !selected.length) return;
    failures.replaceChildren();
    failures.hidden = true;
    await runWorldInfo('正在导入世界书…', async () => {
      let imported = 0, duplicates = 0;
      for (const file of selected) {
        try {
          const { book, duplicate } = await api('/world-info/import', { name: file.name, content: await readImportText(file) });
          updateBook(book);
          if (duplicate) duplicates++;
          else imported++;
        } catch (cause) {
          failures.append(element('li', file.name + ' 未导入 · ' + cause.message));
        }
      }
      renderBooks();
      failures.hidden = !failures.children.length;
      status.textContent = ['导入 ' + imported + ' 本', duplicates ? '跳过重复 ' + duplicates + ' 本' : '',
        failures.children.length ? '失败 ' + failures.children.length + ' 份' : ''].filter(Boolean).join(' · ');
    });
    importer.focus({ preventScroll: true });
  };
  deleteForm.onsubmit = async event => {
    event.preventDefault();
    if (pending || !deleting) return;
    const target = deleting;
    showError(deleteError);
    try {
      await runWorldInfo('正在删除…', async () => {
        await api('/world-info/' + encodeURIComponent(target.id) + '/delete', { confirmed: true });
        books = books.filter(book => book.id !== target.id);
        renderBooks();
        status.textContent = '已删除「' + target.name + '」';
      });
      deleteDialog.close();
      importer.focus({ preventScroll: true });
    } catch (cause) {
      status.textContent = '';
      showError(deleteError, cause.message);
      reload.hidden = false;
    }
  };
  for (const modal of [dialog, deleteDialog]) modal.addEventListener('cancel', event => {
    if (pending) event.preventDefault();
  });
  deleteDialog.addEventListener('close', () => { deleting = null; });
  dialog.addEventListener('close', () => opener.focus({ preventScroll: true }));
}
$('#settings-button').onclick = safe(settings);
$('#welcome-settings').onclick = safe(settings);
$('#welcome-import').onclick = () => $('#import-save').click();
for (const button of document.querySelectorAll('.close')) button.onclick = () => button.closest('dialog').close();
$('#message-edit-close').onclick = $('#message-edit-cancel').onclick = () => closeMessageEditor();
$('#message-edit-dialog').addEventListener('cancel', event => { event.preventDefault(); closeMessageEditor(); });
$('#message-edit-form').onsubmit = async event => {
  event.preventDefault();
  const editing = editingMessage; if (!editing || busy || startingRun || messageOperation || messageChangesLocked()) return;
  const text = $('#message-edit-input').value.trim();
  const hasImages = Array.isArray(editing.message.content) && editing.message.content.some(part => part.type === 'image_url');
  if (!text && !hasImages) { $('#message-edit-error').textContent = '输入不能为空'; $('#message-edit-input').focus(); return; }
  const view = captureMessageView(editing.message.messageId, 'edit', editing.source);
  closeMessageEditor(false);
  const restoreInput = previewEditedInput(editing.message.messageId, text);
  try {
    await run({ text, variant: { messageId: editing.message.messageId, action: 'edit', expectedRevision: editing.revision }, view });
  } catch (error) {
    if (sessionId === editing.sessionId) {
      const current = session?.messages.find(message => message.messageId === editing.message.messageId);
      if (current) { openMessageEditor(current, messageRow(current.messageId)?.querySelector('[data-message-action="edit"]'), text, error.message); return; }
    }
    toast(error.message);
  } finally { restoreInput?.(); }
};
$('#new-session').onclick = $('#header-new-session').onclick = safe(async () => {
  if (startingRun || busy || messageOperation || deletingSlot || !currentSlot()) return;
  startingRun = true; controls();
  try { await newSession(); }
  finally { startingRun = false; controls(); }
});
$('#slot-select').onchange = safe(async e => { slotId = e.target.value; sessionId = null; session = null; await refresh(); const latest = state.sessions.filter(s => s.slotId === slotId).at(-1); if (latest) await selectSession(latest.id); else await newSession(); setSidebar(false); });
$('#add-slot').onclick = safe(async () => { const s = await api('/slots', { name: `存档 ${state.slots.length + 1}` }); slotId = s.id; sessionId = null; await refresh(); await newSession(); });
async function readImportText(file) {
  return globalThis.MeijuTavernCard?.decode
    ? globalThis.MeijuTavernCard.decode(new Uint8Array(await file.arrayBuffer())) : file.text();
}
$('#import-save').onclick = () => $('#import-file').click();
$('#import-file').onchange = safe(async e => {
  const file = e.target.files[0]; if (!file) return;
  try {
    const text = await readImportText(file);
    const s = await api('/import', { save:text, filename:file.name });
    slotId = s.id; sessionId = null; session = null;
    await refresh();
    // A partial save can contain several characters but no selected one.
    // The file is already imported. Let the user pick before creating a session.
    if (!s.sessionId && currentSlot()?.personaInfo?.error) {
      $('#messages').replaceChildren(); $('#artifacts').replaceChildren(); $('#retry').hidden = true;
      $('#session-title').textContent = currentSlot().name;
      $('#status').textContent = '文件已导入，请选择角色或填写人设覆盖';
      await $('#persona-button').onclick();
      return;
    }
    if (s.sessionId) await selectSession(s.sessionId); else await newSession();
    toast(!s.phoneSlot ? '已导入独立聊天空间，可同步到手机' : s.replaced
      ? `已更新槽位 ${s.phoneSlot}，原档已备份；新会话使用导入人设` : `已导入槽位 ${s.phoneSlot}`);
  } finally { e.target.value = ''; }
});
$('#export-save').onclick = safe(async () => { const save = await api(`/slots/${slotId}/export`); download(new Blob([JSON.stringify(save, null, 2)], { type: 'application/json' }), `Perch_槽位${save.slotId ?? '桌面'}_桌面导出.json`); });
function renderPendingImages(){ $('#image-preview').replaceChildren(...pendingImages.map((item,i)=>{const box=element('div'),img=element('img');img.src=item.url;img.alt=item.name;const remove=element('button','×');remove.type='button';remove.setAttribute('aria-label','移除图片 '+item.name);remove.onclick=()=>{pendingImages.splice(i,1);renderPendingImages();};box.append(img,remove);return box;})); }
async function addImages(files){
  if(busy||session?.closed)return; preparingImages++;controls();
  try{for(const file of files){if(pendingImages.length>=4)throw new Error('每次最多4张图片');if(!/^image\/(png|jpeg|webp|gif)$/.test(file.type))throw new Error('请选择PNG/JPEG/WebP/GIF图片');if(file.size>20*1024*1024)throw new Error('原图超过20 MiB');const bitmap=await createImageBitmap(file);try{const scale=Math.min(1,1536/Math.max(bitmap.width,bitmap.height)),canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);pendingImages.push({name:file.name||'粘贴图片',url:canvas.toDataURL('image/jpeg',.85)});}finally{bitmap.close();}renderPendingImages();}}
  finally{preparingImages--;controls();}
}
$('#attach-image').onclick=()=>$('#image-file').click();
$('#image-file').onchange=safe(async e=>{try{await addImages([...e.target.files]);}finally{e.target.value='';}});
$('#chat-input').addEventListener('paste',safe(async e=>{const images=[...e.clipboardData.items].filter(m=>m.type.startsWith('image/')).map(m=>m.getAsFile()).filter(Boolean);if(images.length){e.preventDefault();await addImages(images);}}));
$('#chat-form').addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();});
$('#chat-form').addEventListener('drop',safe(async e=>{if(e.dataTransfer.files.length){e.preventDefault();await addImages([...e.dataTransfer.files]);}}));
$('#chat-form').onsubmit = safe(async e => {
  e.preventDefault();
  if (preparingImages) return;
  const text = $('#chat-input').value.trim();
  if (text || pendingImages.length) await run({ text });
  else if (canContinueChat()) await run(canReplyAgain() ? { retry:true } : { text:'' });
});
$('#chat-input').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#chat-form').requestSubmit(); } };
for (const button of openingButtons) {
  button.onclick = safe(() => run({ openingMode: button.dataset.openingMode }));
}
referenceButton.onclick = () => {
  referenceSession = referenceSession === sessionId ? null : sessionId;
  controls();
};
$('#retry').onclick = safe(() => run({ retry: true }));
$('#stop').onclick = safe(() => api(`/sessions/${sessionId}/stop`, {}));
$('#finish-session').onclick = safe(() => run({ diary: true }));
let summaryView;
function closeSummary() {
  clearTimeout(summaryView?.timer);
  summaryView = null;
  $('#diary-summary').hidden = true;
}
$('#content-dialog').addEventListener('close', closeSummary);
function renderSummary(view, note = '') {
  if (summaryView !== view) return;
  const s = view.data, running = view.running || s.busy;
  $('#diary-summary').hidden = false;
  $('#summary-progress').textContent = `日记总结 · 已覆盖 ${s.count} / ${s.total} 篇`;
  $('#summary-usage').textContent = s.requests
    ? `总结请求 ${s.requests} 次 · ${s.reported} 次上报用量 · 输入 ${s.input.toLocaleString()} / 输出 ${s.output.toLocaleString()} token` : '';
  $('#summary-note').textContent = note || (running ? '正在总结…' : s.paused
    ? '自动总结已暂停，手动补全成功后恢复。'
    : s.batches ? `可补 ${s.batches} 批，每批 ${s.batch} 篇，调用模型 1 次。`
    : `再写 ${s.batch - (s.total - s.count)} 篇自动总结。`);
  $('#summary-one').hidden = running || !s.batches;
  $('#summary-one').textContent = s.batches > 1 ? '补全总结（1 批）' : '补全总结';
  $('#summary-all').hidden = running || s.batches < 2;
  $('#summary-all').textContent = `全部补全（${s.batches} 批）`;
  $('#summary-stop').hidden = !view.running || view.remaining < 2 || view.stop;
}
async function refreshSummary(view, note) {
  try {
    const data = await api(view.path);
    if (summaryView !== view || !Number.isInteger(data?.total)) return;
    view.data = data;
    renderSummary(view, note);
    if (data.busy) view.timer = setTimeout(() => refreshSummary(view), 1500);
  } catch (error) {
    if (summaryView !== view) return;
    if (view.data) renderSummary(view, note || error.message);
    else toast(error.message);
  }
}
async function fillSummary(all) {
  const view = summaryView;
  if (!view?.data?.next || view.running || view.data.busy || view.owner !== slotId) return;
  const batches = all ? view.data.batches : 1;
  if (!confirm(`将用当前模型补全 ${batches * view.data.batch} 篇日记，预计发出 ${batches} 次请求，消耗模型额度。失败或关闭日记后不再开始下一批。继续吗？`)) return;
  view.running = true; view.stop = false;
  let note;
  try {
    for (let i = 0; i < batches && !view.stop && view.data.next && summaryView === view && view.owner === slotId && $('#content-dialog').open; i++) {
      view.remaining = batches - i;
      renderSummary(view, `正在补全第 ${i + 1} / ${batches} 批…`);
      view.data = await api(view.path, { next: view.data.next });
    }
    note = view.stop ? '已停止，完成的批次已保存。' : '';
  } catch (error) { note = error.message; }
  finally {
    view.running = false;
    if (summaryView === view) await refreshSummary(view, note);
  }
}
$('#summary-one').onclick = safe(() => fillSummary(false));
$('#summary-all').onclick = safe(() => fillSummary(true));
$('#summary-stop').onclick = () => {
  if (!summaryView?.running) return;
  summaryView.stop = true;
  renderSummary(summaryView, '本批完成后停止。');
};
async function entries(kind, title) {
  const owner = slotId, data = await api(`/slots/${owner}/${kind}`);
  if (owner !== slotId) return;
  $('#content-title').textContent = `${title} · ${data.length}`;
  const slot = currentSlot();
  closeSummary();
  if (kind === 'diaries') {
    summaryView = { owner, path: `/slots/${owner}/diary-summary` };
    refreshSummary(summaryView);
  }
  $('#memory-hint').hidden = kind !== 'memories';
  $('#synced-history').hidden = kind !== 'diaries';
  $('#tavern-history').hidden = kind !== 'diaries' || !slot?.hasArchive;
  $('#tavern-counts').textContent = slot?.hasArchive ? `${slot.summaryCount} 条总结 · ${slot.rowCount} 层原文` : '';
  $('#content-list').replaceChildren(...(data.length ? data.slice().reverse().map(d => { const box = element('div', undefined, 'entry'); box.append(element('small', d.date || (d.timestamp ? new Date(d.timestamp).toLocaleString() : '历史记录')), element('p', d.content || '（原始存档中的空记录）')); if (d.source) box.append(element('small', `来源：${d.source}`)); if (kind === 'memories') { box.prepend(element('small', d.kind === 'event' ? '事件记忆 · ' : '长期事实 · ')); if (d.previousId) box.append(element('small', ' · 已关联前一条经历')); const remove = element('button', '忘记这条记忆', 'memory-delete'); remove.onclick = safe(async () => { if (confirm('忘记这条记忆？原日记和聊天保持原样。已打开的会话仍使用原背景，新会话生效。')) { await api(`/memories/${d.id}/delete`, {}); await entries(kind, title); } }); box.append(remove); } return box; }) : [element('p', `暂时没有${title}。`, 'muted')])); $('#content-dialog').showModal();
}
$('#diary-list').onclick = safe(() => entries('diaries', '日记'));
$('#memory-list').onclick = safe(() => entries('memories', '记忆'));

// History stays read-only until the user explicitly continues a conversation.
// Fetch only the transcript the reader opens.
$('#synced-history').onclick = () => openSyncedHistory();
async function openSyncedHistory(direct = null) {
  if (direct && direct.slotId !== slotId) return;
  const dialog = $('#synced-history-dialog'), list = $('#synced-history-list'), reader = $('#synced-history-reader');
  const back = $('#synced-history-back'), title = $('#synced-history-title'), info = $('#synced-history-info');
  const actions = $('#synced-history-actions'), resume = $('#synced-history-resume'), status = $('#synced-history-status');
  const close = dialog.querySelector('.close');
  const owner = slotId, path = '/slots/' + owner + '/chat-history';
  let request, anchor, position = 0, total = 0;
  const preview = text => {
    const value = MeijuDisplay.visible(String(text || ''));
    return (globalThis.MeijuTavernReading?.preview(value) ?? value).replace(/\s+/g, ' ').trim();
  };
  const stamp = time => {
    const date = new Date(time);
    return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', {
      year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false
    }) : '';
  };
  const end = () => {
    const mark = element('span', 'end', 'synced-history-end');
    mark.title = '已生成日记';
    return mark;
  };
  async function read(area, suffix, render) {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    area.replaceChildren(element('p','正在读取…','muted'));
    try {
      const data = await api(path + suffix, undefined, { signal });
      if (signal.aborted || !dialog.open) return;
      if (slotId !== owner) { dialog.close(); return; }
      render(data);
    } catch (error) {
      if (!signal.aborted && dialog.open) area.replaceChildren(element('p', error.message || '读取失败，请重新打开。', 'form-error'));
    }
  }
  function showList() {
    request?.abort();
    reader.replaceChildren();
    reader.hidden = back.hidden = actions.hidden = true;
    resume.onclick = null;
    title.textContent = '聊天记录';
    info.textContent = total ? total + ' 段' : '';
    list.hidden = false;
    list.scrollTop = position;
    anchor?.focus({preventScroll:true});
  }
  function openTranscript(entry, button) {
    position = list.scrollTop; anchor = button;
    list.hidden = true;
    reader.hidden = false;
    back.hidden = !!direct;
    title.textContent = direct ? '手机聊天记录' : entry.character || '聊天记录';
    info.textContent = entry.count + ' 条';
    (direct ? close : back).focus({preventScroll:true});
    const suffix = '/' + encodeURIComponent(entry.id);
    read(reader, suffix, record => {
      info.textContent = record.messages.length + ' 条';
      const body = document.createDocumentFragment();
      body.append(element('time',stamp(record.time),'synced-history-time'));
      for (const row of record.messages) {
        if (row.role !== 'user' && row.role !== 'assistant') continue;
        const content = typeof row.text === 'string' ? row.text : '';
        const image = typeof row.image === 'string' && /^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(row.image);
        if (!content.trim() && !image) continue;
        const bubble = renderMessage({ role:row.role, content });
        if (image) {
          const img = element('img', undefined, 'chat-image');
          img.loading = 'lazy'; img.alt = '聊天图片'; img.src = row.image;
          bubble.append(img);
        }
        body.append(bubble);
      }
      if (record.diarySaved) body.append(end());
      reader.replaceChildren(body);
      reader.scrollTop = 0;
      if (record.open && !record.diarySaved) {
        actions.hidden = false;
        status.textContent = '可继续';
        let target;
        resume.onclick = async () => {
          if (resume.disabled || owner !== slotId) return;
          if (busy || startingRun || streaming || preparingImages || deletingSlot || messageOperation) {
            status.textContent = '请等当前操作完成后再继续。';
            return;
          }
          back.disabled = close.disabled = resume.disabled = true;
          status.textContent = '正在打开会话…';
          try {
            target ||= await api(path + suffix + '/resume', {revision:record.revision});
            if (!dialog.open || slotId !== owner) return;
            await selectSession(target.id, {resume:true});
            dialog.close();
            $('#content-dialog').close();
            setSidebar(false, false);
            $('#chat-input').focus();
          } catch (error) {
            status.textContent = error.message || '无法继续这段聊天，请重试。';
          } finally {
            back.disabled = close.disabled = resume.disabled = false;
          }
        };
      }
    });
  }
  back.onclick = showList;
  dialog.oncancel = event => {
    if (back.disabled) event.preventDefault();
    else if (!direct && !reader.hidden) { event.preventDefault(); showList(); }
  };
  dialog.onclose = () => {
    request?.abort();
    resume.onclick = back.onclick = dialog.oncancel = dialog.onclose = null;
    list.replaceChildren(); reader.replaceChildren();
  };
  showList();
  dialog.showModal();
  if (direct) return openTranscript(direct);
  await read(list, '', rows => {
    total = rows.length;
    info.textContent = total + ' 段';
    if (!total) {
      list.replaceChildren(element('p','还没有聊天记录。手机上的记录会在同步后出现在这里。','muted'));
      return;
    }
    list.replaceChildren(...rows.sort((a,b) => b.time - a.time).map(entry => {
      const row = element('button', undefined, 'synced-history-row');
      row.type = 'button';
      const meta = element('span', undefined, 'synced-history-meta');
      const open = entry.open && !entry.diarySaved;
      meta.append(element('time',stamp(entry.time)),element('span',(open ? '可继续 · ' : '') + entry.count + ' 条',open ? 'resumable' : ''));
      row.append(meta,element('strong', preview(entry.title) || entry.character || '对话'));
      const copy = preview(entry.excerpt);
      if (copy) row.append(element('span', copy, 'synced-history-excerpt'));
      if (entry.diarySaved) row.append(end());
      row.onclick = () => openTranscript(entry, row);
      return row;
    }));
  });
}

function syncCompletion(last) {
  const result = last.result, world = result?.worldLibrary;
  const errors = Array.isArray(result?.errors) ? [...result.errors] : [];
  if (world?.error) errors.push('手机世界书刷新失败（' + world.error + '）');
  const parts = [errors.length ? '部分完成' : '同步完成'];
  if (errors.length) parts.push(errors.join('；'));
  for (const [key, label] of [['persona','用户人设'], ['preset','酒馆预设'], ['roles','角色参考图']]) {
    const status = result?.chatSettings?.[key];
    if (status) parts.push(label + ' ' + status);
  }
  if (result?.spaces?.total) parts.push('已同步独立聊天空间 '+result.spaces.total+' 个');
  if (Number.isInteger(result?.roleOverrides) && result.roleOverrides > 0)
    parts.push('角色人设覆盖已写回电脑 '+result.roleOverrides+' 份');
  const summaries = result?.diarySummaries;
  if (Number.isInteger(summaries?.toPC) && Number.isInteger(summaries?.toPhone)) {
    parts.push('累计日记摘要到电脑 '+summaries.toPC+' 份，到手机 '+summaries.toPhone+' 份'+
      (summaries.conflicts ? '，'+summaries.conflicts+' 处差异已各自保留' : '')+
      (summaries.skipped ? '，跳过 '+summaries.skipped+' 份，请稍后再同步' : ''));
  }
  const history = result?.chatHistory;
  if (Number.isInteger(history?.toPC) && Number.isInteger(history?.toPhone)) {
    parts.push('本次更新 · 到电脑 ' + history.toPC + ' 段 · 到手机 ' + history.toPhone + ' 段');
    const count = phoneRows().length;
    if (count) parts.push('当前槽位有 ' + count + ' 段手机聊天，可在左侧「会话记录」点「手机」查看');
  }
  if (!world?.error && Number.isInteger(world?.books) && world.books >= 0) {
    const update = typeof world.changed === 'boolean' ? (world.changed ? ' · 已更新' : ' · 已一致') : '';
    parts.push('手机世界书 ' + world.books.toLocaleString() + ' 本' + update);
  }
  parts.push(new Date(last.timestamp).toLocaleTimeString());
  return parts.join(' · ');
}
function showSync(s) {
  const info = $('#sync-info'); info.replaceChildren(element('p', s.enabled ? '同步入口已开启' : '同步入口已关闭', 'muted'));
  if (s.enabled) { for (const address of s.addresses) info.append(element('p', address, 'sync-address')); if (!s.devices.length || $('#sync-advanced').open) info.append(element('div', s.pairingCode || '点击刷新配对码', 'pair-code')); }
  if (s.enabled && s.discovery?.error) info.append(element('p', '自动查找暂不可用，请在手机手动填写上述当前地址。', 'muted'));
  if (s.enabled) info.append(element('p', '连接时请保持桌面 Agent 运行。手机地址失效后可自动查找，也可点击“查找电脑 / 检查连接”。', 'muted'));
  const pending = s.request && Date.now() - s.request.timestamp < 300000 && s.lastResult?.id !== s.request.id;
  $('#sync-status').textContent = pending ? '等待手机响应…请在手机打开「电脑同步」，请求 5 分钟内有效。' : s.lastResult ? syncCompletion(s.lastResult) : s.devices.length ? '已配对，点击“同步”。也可以在手机点击同步。' : '首次使用请展开下方配对设置。';
  $('#sync-start').disabled = s.enabled; $('#sync-stop').disabled = !s.enabled; $('#sync-renew').disabled = !s.enabled;
  $('#sync-devices').replaceChildren(...s.devices.map(d => { const row = element('div', undefined, 'entry'); row.append(element('p', d.name)); const b = element('button', '解除配对'); b.onclick = safe(async () => showSync(await api('/sync', { action: 'revoke', deviceId: d.id }))); row.append(b); return row; }));
  $('#sync-conflicts').replaceChildren(...s.conflicts.map(c => { const row = element('div', undefined, 'entry'); row.append(element('p', `保留的冲突副本 · ${new Date(c.timestamp).toLocaleString()}`)); const b = element('button', '导出冲突副本'); b.onclick = safe(async () => { const conflict = await api(`/conflicts/${c.id}`); download(new Blob([JSON.stringify(conflict, null, 2)], { type: 'application/json' }), `同步冲突-${c.id}.json`); }); row.append(b); return row; }));
}
$('#sync-now').onclick = safe(async () => { showSync(await api('/sync', { action: 'sync' })); if (!state.sync.devices.length) { $('#sync-advanced').open = true; await refresh(); showSync(state.sync); } });
$('#sync-advanced').addEventListener('toggle', () => { if (state) showSync(state.sync); });
let checkingPhone = false;
async function checkPhoneUpdates() {
  if (checkingPhone || document.hidden || !state) return;
  const panel = $('#sync-dialog');
  if (!panel.open && (!state.syncStamp || !state.sync.enabled || !state.sync.devices?.length || streaming || messageOperation)) return;
  checkingPhone = true;
  try {
    await refresh(!panel.open);
    if (panel.open) showSync(state.sync);
  } catch (error) {
    if (panel.open) $('#sync-status').textContent = error.message;
  } finally { checkingPhone = false; }
}
setInterval(checkPhoneUpdates, 4000);
document.addEventListener('visibilitychange', checkPhoneUpdates);
window.addEventListener('focus', checkPhoneUpdates);
$('#sync-button').onclick = safe(async () => { await refresh(); showSync(state.sync); $('#sync-dialog').showModal(); });
for (const [selector, action] of [['#sync-start', 'start'], ['#sync-stop', 'stop'], ['#sync-renew', 'pair']]) $(selector).onclick = safe(async () => { showSync(await api('/sync', { action })); await refresh(); });
safe(async () => { await refresh(); const latest = state.sessions.filter(s => s.slotId === slotId).at(-1); if (latest) await selectSession(latest.id); else controls(); })();
setInterval(() => { if (!streaming && session?.status === 'running') safe(() => selectSession(sessionId))(); }, 2500);
