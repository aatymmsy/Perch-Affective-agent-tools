/* Browser-local appearance only. Images never enter application requests. */
(function (root) {
  'use strict';
  if (root.MeijuAppearance) return;
  const doc = root.document, key = 'meiju.appearance', baseKey = key + '.base', scaleKey = key + '.scale', backgroundKey = key + '.background';
  const choices = [['system', '跟随系统'], ['dark', '深色'], ['light', '浅色']];
  const valid = value => choices.some(([id]) => id === value);
  const stored = name => { try { return root.localStorage.getItem(name); } catch { return null; } };
  const persist = (name, value) => { try { root.localStorage.setItem(name, value); } catch {} };
  const media = root.matchMedia('(prefers-color-scheme: dark)');
  const legacy = stored(key), remembered = stored(baseKey), savedBackground = stored(backgroundKey);
  let customEnabled = savedBackground === null ? legacy === 'custom' : savedBackground === 'true';
  let preference = legacy === 'none' && customEnabled ? 'none' : valid(legacy) ? legacy : valid(remembered) ? remembered : 'dark';
  let lastBase = valid(preference) ? preference : valid(remembered) ? remembered : 'dark';
  if (legacy === 'custom') { persist(key, preference); persist(baseKey, preference); persist(backgroundKey, String(customEnabled)); }
  let scale = Math.min(1.8, Math.max(1, Number(stored(scaleKey)) || 1));
  let panel, toggle, customToggle, custom, note, background, image, slider, output, remove, objectURL;
  let hasImage = false, edit = 0;

  function apply() {
    const theme = preference === 'none' ? 'image' : preference === 'dark' || preference === 'system' && media.matches ? 'dark' : 'light';
    doc.documentElement.dataset.appearance = preference;
    doc.documentElement.dataset.theme = theme;
    doc.documentElement.dataset.background = customEnabled && hasImage ? 'custom' : 'none';
    doc.documentElement.style.setProperty('--appearance-image-scale', String(scale));
    for (const button of panel?.querySelectorAll('[data-appearance-choice]') || []) button.setAttribute('aria-pressed', String(button.dataset.appearanceChoice === preference));
    if (customToggle) customToggle.checked = customEnabled;
    if (custom) custom.hidden = !customEnabled;
    if (background) background.hidden = !customEnabled || !hasImage;
    if (slider) { slider.value = String(Math.round(scale * 100)); slider.disabled = !hasImage; }
    if (output) output.value = Math.round(scale * 100) + '%';
    if (remove) remove.disabled = !hasImage;
  }
  function select(value) { if (!valid(value) && !(value === 'none' && customEnabled)) return; preference = value; persist(key, value); if (valid(value)) { lastBase = value; persist(baseKey, value); } apply(); }
  function setCustom(value) { customEnabled = value; persist(backgroundKey, String(value)); if (!value && preference === 'none') select(lastBase); apply(); positionPanel(); }
  function message(text, error = false) { if (note) { note.textContent = text; note.classList.toggle('appearance-error', error); positionPanel(); } }
  function database(action, value) {
    return new Promise((resolve, reject) => {
      if (!root.indexedDB) { reject(new Error('unavailable')); return; }
      const request = root.indexedDB.open('meiju-appearance', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('settings');
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('blocked'));
      request.onsuccess = () => {
        const db = request.result;
        let result;
        try {
          const transaction = db.transaction('settings', action === 'get' ? 'readonly' : 'readwrite'), store = transaction.objectStore('settings');
          const operation = action === 'get' ? store.get('background') : action === 'put' ? store.put(value, 'background') : store.delete('background');
          operation.onsuccess = () => { result = operation.result; };
          transaction.oncomplete = () => { db.close(); resolve(result); };
          transaction.onerror = transaction.onabort = () => { db.close(); reject(transaction.error || new Error('storage')); };
        } catch (error) { db.close(); reject(error); }
      };
    });
  }
  async function decode(blob) {
    if (!(blob instanceof Blob) || !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'].includes(blob.type) || !blob.size || blob.size > 20 * 1024 * 1024) throw new Error('format');
    const url = URL.createObjectURL(blob), probe = new Image();
    try { probe.src = url; await probe.decode(); if (!probe.naturalWidth || !probe.naturalHeight) throw new Error('image'); return url; }
    catch (error) { URL.revokeObjectURL(url); throw error; }
  }
  function showImage(url) {
    const previous = objectURL; objectURL = url; image.src = url; hasImage = true; apply();
    if (previous) URL.revokeObjectURL(previous);
  }
  async function chooseImage(file) {
    if (!file) return;
    const revision = ++edit;
    message('正在读取本地图片…');
    let url;
    try { url = await decode(file); }
    catch { if (revision === edit) message('请选择20 MiB以内、可正常打开的 PNG、JPEG、WebP、GIF 或 AVIF 图片。', true); return; }
    if (revision !== edit) { URL.revokeObjectURL(url); return; }
    let saved = true;
    try { await database('put', file.slice(0, file.size, file.type)); } catch { saved = false; }
    if (revision !== edit) { URL.revokeObjectURL(url); return; }
    // A later mode selection wins even while decode/IndexedDB is pending.
    showImage(url);
    message(saved ? '仅保存在此浏览器，不上传。图片居中铺满，随窗口自动适应。' : '图片已在当前窗口生效；浏览器无法持久保存，关闭后需重新选择。', !saved);
  }
  function node(tag, className, text) { const element = doc.createElement(tag); if (className) element.className = className; if (text) element.textContent = text; return element; }
  function positionPanel() {
    if (!panel || panel.hidden) return;
    const rect = toggle.getBoundingClientRect(), width = Math.min(288, root.innerWidth - 24);
    panel.style.width = width + 'px'; panel.style.maxHeight = Math.max(100, root.innerHeight - 24) + 'px';
    panel.style.left = Math.max(12, Math.min(rect.left, root.innerWidth - width - 12)) + 'px';
    const height = panel.getBoundingClientRect().height;
    panel.style.top = Math.max(12, Math.min(rect.bottom + 7, root.innerHeight - height - 12)) + 'px';
  }
  function closePanel(restoreFocus = false) { if (!panel) return; panel.hidden = true; toggle.setAttribute('aria-expanded', 'false'); if (restoreFocus) toggle.focus({ preventScroll: true }); }
  function mount() {
    const actionsRow = doc.querySelector('.sidebar .slot-actions') || doc.querySelector('.sidebar');
    if (!actionsRow || doc.getElementById('mj-appearance')) return;
    background = node('div', 'appearance-background'); background.hidden = true; background.setAttribute('aria-hidden', 'true');
    image = node('img'); image.alt = ''; image.draggable = false; background.append(image); doc.body.prepend(background);
    toggle = doc.getElementById('appearance-toggle') || node('button', '', '外观'); toggle.id = 'appearance-toggle'; toggle.type = 'button'; toggle.setAttribute('aria-controls', 'mj-appearance'); toggle.setAttribute('aria-expanded', 'false');
    if (!toggle.isConnected) actionsRow.append(toggle);
    panel = node('div', 'appearance-panel'); panel.id = 'mj-appearance'; panel.hidden = true; panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', '外观设置');
    const heading = node('div', 'appearance-heading'); heading.append(node('strong', '', '外观'));
    const close = node('button', '', '×'); close.type = 'button'; close.setAttribute('aria-label', '收起外观'); close.onclick = () => closePanel(true); heading.append(close); panel.append(heading);
    const palette = node('fieldset', 'appearance-control'); palette.append(node('legend', '', '底色'));
    const options = node('div', 'appearance-options'); options.setAttribute('role', 'group'); options.setAttribute('aria-label', '底色');
    for (const [value, label] of choices) {
      const button = node('button', 'appearance-choice', label); button.type = 'button'; button.dataset.appearanceChoice = value;
      button.addEventListener('click', () => select(preference === value && customEnabled ? 'none' : value)); options.append(button);
    }
    palette.append(options); panel.append(palette);
    const backgroundLabel = node('label', 'appearance-background-toggle'); customToggle = node('input'); customToggle.type = 'checkbox'; customToggle.id = 'mj-appearance-custom'; customToggle.setAttribute('aria-describedby', 'appearance-palette-hint'); customToggle.addEventListener('change', () => setCustom(customToggle.checked)); backgroundLabel.append(customToggle, node('span', '', '自定义背景')); panel.append(backgroundLabel);
    const hint = node('p', 'appearance-help', '开启后，再次点已选底色，仅显示图片。'); hint.id = 'appearance-palette-hint'; panel.append(hint);
    custom = node('div', 'appearance-custom');
    const file = node('input'); file.type = 'file'; file.hidden = true; file.accept = 'image/png,image/jpeg,image/webp,image/gif,image/avif'; file.setAttribute('aria-label', '选择本地背景图片');
    file.addEventListener('change', () => { chooseImage(file.files[0]); file.value = ''; });
    const actions = node('div', 'appearance-image-actions'), picker = node('button', '', '选择图片'); picker.type = 'button'; picker.addEventListener('click', () => file.click());
    remove = node('button', '', '移除'); remove.type = 'button'; remove.addEventListener('click', async () => {
      const revision = ++edit;
      try { await database('delete'); }
      catch { if (revision === edit) message('图片仍保存在浏览器中，暂时无法移除；请稍后重试。', true); return; }
      if (revision !== edit) return;
      if (objectURL) URL.revokeObjectURL(objectURL); objectURL = null; image.removeAttribute('src'); hasImage = false; scale = 1; persist(scaleKey, '1'); apply(); message('图片已移除，请选择新的本地图片。');
    });
    actions.append(picker, remove);
    const scaleLabel = node('label', 'appearance-scale-label', '缩放'); slider = node('input'); slider.id = 'mj-appearance-scale'; slider.type = 'range'; slider.min = '100'; slider.max = '180'; slider.step = '5'; scaleLabel.htmlFor = slider.id;
    output = node('output'); output.htmlFor = slider.id; scaleLabel.append(output);
    slider.addEventListener('input', () => { scale = Number(slider.value) / 100; persist(scaleKey, String(scale)); apply(); });
    const fit = node('button', 'appearance-fit', '适应窗口'); fit.type = 'button'; fit.addEventListener('click', () => { scale = 1; persist(scaleKey, '1'); apply(); });
    note = node('p', 'appearance-note', '仅保存在此浏览器，不上传。选择图片后自动居中铺满。'); note.setAttribute('role', 'status'); note.setAttribute('aria-live', 'polite');
    custom.append(file, actions, scaleLabel, slider, fit, note); panel.append(custom); actionsRow.append(panel); apply();
    toggle.addEventListener('click', () => { if (!panel.hidden) closePanel(); else { panel.hidden = false; toggle.setAttribute('aria-expanded', 'true'); positionPanel(); (panel.querySelector('[data-appearance-choice][aria-pressed="true"]') || customToggle).focus({ preventScroll: true }); } });
    doc.addEventListener('keydown', event => { if (event.key === 'Escape' && !panel.hidden) { event.preventDefault(); event.stopPropagation(); closePanel(true); } });
    doc.addEventListener('pointerdown', event => { if (!panel.hidden && !panel.contains(event.target) && !toggle.contains(event.target)) closePanel(); });
    panel.addEventListener('focusout', () => { root.setTimeout(() => { if (!panel.hidden && !panel.contains(doc.activeElement) && doc.activeElement !== toggle) closePanel(); }, 0); });
    root.addEventListener('resize', positionPanel); doc.addEventListener('scroll', positionPanel, true);
    const revision = edit;
    database('get').then(async blob => {
      if (!blob || edit !== revision) return;
      const url = await decode(blob);
      if (edit !== revision) { URL.revokeObjectURL(url); return; }
      showImage(url);
    }).catch(() => { if (edit === revision && customEnabled) message('浏览器无法读取已保存图片，请重新选择。', true); });
  }
  media.addEventListener('change', () => { if (preference === 'system') apply(); });
  root.addEventListener('storage', event => {
    if (event.key === key) { preference = event.newValue === 'none' && customEnabled ? 'none' : valid(event.newValue) ? event.newValue : lastBase; if (valid(preference)) lastBase = preference; apply(); }
    if (event.key === backgroundKey) { customEnabled = event.newValue === 'true'; if (!customEnabled && preference === 'none') preference = lastBase; apply(); positionPanel(); }
    if (event.key === scaleKey) { scale = Math.min(1.8, Math.max(1, Number(event.newValue) || 1)); apply(); }
  });
  apply();
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', mount, { once: true }); else mount();
  root.MeijuAppearance = { get preference() { return preference; }, get customBackground() { return customEnabled; }, get theme() { return doc.documentElement.dataset.theme; } };
})(globalThis);
