/* An in-memory conversation shared by desktop and mobile. */
(function () {
  'use strict';

  const icons = {
    chat: '<path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-5 3V6a2 2 0 0 1 2-2Z" stroke-dasharray="3 2"/><path d="M8 11h.01m4 0h.01m4 0h.01"/>',
    back: '<path d="M19 12H5m6-6-6 6 6 6"/>',
    send: '<path d="m5 12 7-7 7 7M12 5v15"/>',
  };
  function button(label, icon) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'temporary-chat-icon';
    node.setAttribute('aria-label', label);
    node.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[icon] + '</svg>';
    return node;
  }

  function cleanReply(text) {
    if (typeof text !== 'string') return '';
    return (window.MeijuSyncEngine?.stripMemory?.(text) ?? text)
      .replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '')
      .replace(/<(?:好感变化|信任变化|害羞变化):\s*[+-]?\d+>/g, '').trim();
  }

  function context(rows, text) {
    const tail = [{ role: 'user', content: text }];
    let size = text.length;
    for (let i = rows.length - 2; i >= 0 && tail.length < 23; i -= 2) {
      const added = rows[i].content.length + rows[i + 1].content.length;
      if (size + added > 28000) break;
      size += added;
      tail.unshift(rows[i], rows[i + 1]);
    }
    return tail;
  }

  function groupFor(role, content, next = null) {
    return { role, index: 0, versions: [{ content, next }] };
  }

  const selected = group => group.versions[group.index];

  function activeGroups(root) {
    const groups = [];
    for (let group = root; group; group = selected(group).next) groups.push(group);
    return groups;
  }

  const cardFields = [
    ['name', '姓名'], ['description', '角色描述'], ['personality', '性格'], ['scenario', '场景'],
    ['characters', '人物'], ['roles', '角色'], ['first_mes', '开场'], ['alternate_greetings', '备选开场'],
    ['mes_example', '对白示例'], ['creator_notes', '作者说明'], ['system_prompt', '人设指令'],
    ['post_history_instructions', '对话补充'],
  ];
  const structuredFields = ['characters', 'roles', 'alternate_greetings'];

  function personaText(card) {
    const persona = card?.data ?? card;
    return cardFields.flatMap(([key, name]) => {
      const value = persona?.[key];
      if (typeof value === 'string' && value.trim()) return [name + '：' + value.trim()];
      if (structuredFields.includes(key) && value && typeof value === 'object' && Object.keys(value).length)
        return [name + '：' + JSON.stringify(value)];
      return [];
    }).join('\n\n');
  }

  function contextProfile(source) {
    const profile = Object.fromEntries(['name', 'description', 'personality', 'scenario', 'creator_notes']
      .filter(field => typeof source?.[field] === 'string').map(field => [field, source[field].slice(0, 12000)]));
    const age = source?.age;
    if (typeof age === 'number' || typeof age === 'string' && age.length <= 32) profile.age = age;
    return profile;
  }

  function slotProfile(source, key) {
    const profile = contextProfile(source);
    if (Array.isArray(source?.characters)) profile.characters = source.characters.map(contextProfile);
    const depthPrompt = source?.extensions?.depth_prompt?.prompt;
    if (typeof depthPrompt === 'string') profile.depthPrompt = depthPrompt.slice(0, 12000);
    if (key != null) profile.characterKey = String(key).slice(0, 240);
    if (Array.isArray(source?.tags)) profile.tags = source.tags.filter(tag => typeof tag === 'string')
      .slice(0, 100).map(tag => tag.slice(0, 240));
    return profile;
  }

  const tavernKey = 'meiju-tavern-card-v1';
  function importedCard({ data }, backup) {
    const slot = { tavernCard: data, profile: slotProfile(data, backup ? tavernKey : undefined) };
    if (backup) {
      const { diary, prompts } = backup;
      const saved = prompts[tavernKey].meiju || {};
      const user = prompts['meiju-tavern-settings-v1']?.user ?? saved.user;
      slot.meiju = {};
      if (typeof user === 'string' && user.trim()) slot.meiju.user = user.trim();
      if (Number.isInteger(saved.greeting)) slot.meiju.greeting = saved.greeting;
      if (saved.withBook === false) slot.meiju.withBook = false;
      Object.assign(slot, window.MeijuSavedPersona.recentDiaries(diary));
    }
    const text = window.MeijuMobileTavern?.profileText?.(data, slot.meiju?.user) || personaText(data);
    return { text, slot };
  }

  function personaFromJson(card, name) {
    const { gameData, prompts, diary } = card?.data ?? {};
    const codec = window.MeijuTavernCard;
    if (!gameData || !prompts || typeof prompts !== 'object' || Array.isArray(prompts)) {
      return codec ? importedCard(codec.parse(card, name)) : { text: personaText(card) };
    }
    if (codec && prompts[tavernKey]) return importedCard(codec.parse(prompts[tavernKey]), card.data);

    const selected = window.MeijuSavedPersona.selectedCard(gameData);
    let key, text;
    if (selected) {
      key = selected.key;
      text = Object.hasOwn(prompts, key) ? personaText(prompts[key]) : '';
      if (!text) throw new Error('这份槽位备份没有可用的当前人设卡，请选择单张人设卡');
    } else {
      const cards = Object.entries(prompts).map(([id, data]) => [id, personaText(data)]).filter(([, value]) => value);
      if (!cards.length) return { text: '' };
      if (cards.length > 1) throw new Error('这份槽位备份有多张人设卡，无法确定当前人设，请选择单张人设卡');
      [key, text] = cards[0];
    }
    const source = prompts[key]?.data ?? prompts[key];
    return { text, slot: { ...window.MeijuSavedPersona.recentDiaries(diary), profile: slotProfile(source, key) } };
  }

  async function readPersonaFile(file) {
    const extension = file.name.split('.').at(-1)?.toLowerCase();
    if (window.MeijuTavernCard && (extension === 'png' || file.type === 'image/png')) {
      return importedCard(await window.MeijuTavernCard.read(file));
    }
    if (!['txt', 'md', 'markdown', 'json'].includes(extension)) {
      throw new Error(window.MeijuTavernCard ? '请选择 PNG、JSON、TXT 或 MD 文件' : '请选择 JSON、TXT 或 MD 文件');
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    let text;
    try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes).trim(); }
    catch { throw new Error('无法识别文字编码，请另存为 UTF-8'); }
    if (extension === 'json') {
      let card;
      try { card = JSON.parse(text); }
      catch { throw new Error('JSON 文件格式有误'); }
      const imported = personaFromJson(card, file.name.replace(/\.json$/i, ''));
      if (!imported.text) throw new Error('JSON 中没有可用的人设字段');
      return imported;
    }
    if (!text) throw new Error('人设文件是空的');
    return { text };
  }

  function mount(reply, getSlot, loadPersona, onReply) {
    const fileHint = window.MeijuTavernCard ? 'PNG、JSON、TXT、MD' : 'JSON、TXT、MD';
    const entry = button('临时对话', 'chat');
    entry.id = 'temporary-chat';
    entry.setAttribute('aria-haspopup', 'dialog');
    const dialog = document.createElement('dialog');
    dialog.id = 'temporary-chat-dialog';
    dialog.setAttribute('aria-labelledby', 'temporary-chat-heading');
    dialog.innerHTML = '<header><div class="temporary-chat-title"><h2 id="temporary-chat-heading">临时对话</h2><span class="temporary-chat-persona" role="status"></span></div></header>'
      + '<main class="temporary-chat-main"><button class="temporary-chat-insert" type="button"><svg width="44" height="44" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5h21l8 8v26a3 3 0 0 1-3 3H12a3 3 0 0 1-3-3V5Z"/><path d="M30 5v8h8M16 20h12m-12 6h7"/><path class="temporary-chat-plus" d="M31 31h12m-6-6v12"/></svg><span>插入人设</span></button>'
      + '<form class="temporary-chat-editor" hidden><label for="temporary-chat-persona-input">插入人设</label>'
      + '<div class="temporary-chat-file-row"><button type="button" class="temporary-chat-choose-file"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8V6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v2M3 8h16a2 2 0 0 1 2 2l-1.5 8.5a2 2 0 0 1-2 1.5H6a2 2 0 0 1-2-1.7L3 8Z"/></svg>选择文件</button><span class="temporary-chat-file-status" role="status"></span><input type="file" hidden accept=".json,.txt,.md,.markdown,application/json,text/plain,text/markdown"></div>'
      + '<p class="temporary-chat-slot-info" role="status" hidden></p><textarea id="temporary-chat-persona-input" rows="7" placeholder="也可以粘贴角色设定"></textarea><div class="temporary-chat-editor-actions"><button type="button" class="temporary-chat-reset" hidden>沿用当前人设</button><button type="submit" disabled>使用此人设</button></div></form>'
      + '<div class="temporary-chat-messages" role="log" aria-label="临时消息" tabindex="0" hidden></div></main>'
      + '<footer><form class="temporary-chat-compose"><textarea rows="2" maxlength="6000" aria-label="临时消息" placeholder="输入消息"></textarea><p class="temporary-chat-status" role="status"></p></form></footer>'
      + '<dialog class="temporary-chat-edit-dialog" aria-labelledby="temporary-chat-edit-title"><form><h3 id="temporary-chat-edit-title">重新编辑</h3>'
      + '<textarea rows="5" maxlength="6000" aria-label="修改输入内容"></textarea><p class="temporary-chat-status" role="alert"></p>'
      + '<div class="temporary-chat-editor-actions"><button type="button">取消</button><button type="submit">保存并重新生成</button></div></form></dialog>';

    const find = selector => dialog.querySelector(selector);
    const back = button('返回', 'back');
    const send = button('发送临时消息', 'send');
    send.type = 'submit';
    const title = find('.temporary-chat-persona');
    const list = find('.temporary-chat-messages');
    const status = find('.temporary-chat-status');
    const form = find('.temporary-chat-compose');
    const input = form.querySelector('textarea');
    const insert = find('.temporary-chat-insert');
    const editor = find('.temporary-chat-editor');
    const personaInput = editor.querySelector('textarea');
    const slotInfo = find('.temporary-chat-slot-info');
    const applyPersona = editor.querySelector('[type="submit"]');
    const reset = find('.temporary-chat-reset');
    const chooseFile = find('.temporary-chat-choose-file');
    const fileInput = editor.querySelector('input[type="file"]');
    // The Android host uses only the first accept type when opening DocumentsUI.
    // Let the system show all documents and validate the selected extension here.
    if (window.MEIJU_DUAL_UI) fileInput.accept = '*/*';
    else if (window.MeijuTavernCard) fileInput.accept += ',.png,image/png';
    const fileStatus = find('.temporary-chat-file-status');
    const editDialog = find('.temporary-chat-edit-dialog');
    const editInput = editDialog.querySelector('textarea');
    const editError = editDialog.querySelector('[role="alert"]');
    const editCancel = editDialog.querySelector('[type="button"]');
    const editSave = editDialog.querySelector('[type="submit"]');
    find('header').prepend(back);
    form.insertBefore(send, status);
    document.body.append(dialog);
    let owner = null;

    const chosenPersona = () => owner?.custom || owner?.base;
    const isBackup = slot => !!slot && (!slot.tavernCard || slot.count != null);
    function paint() {
      const editing = !!owner?.editing;
      const chatting = !!(owner?.root || owner?.pending);
      const backup = isBackup(owner?.slotImport);
      title.textContent = backup ? '临时槽位' : owner?.custom ? '临时人设' : '当前人设';
      insert.hidden = editing || chatting;
      insert.lastElementChild.textContent = backup ? '更换临时槽位' : owner?.custom ? '更换临时人设' : '插入人设';
      editor.hidden = !editing;
      reset.hidden = !owner?.custom;
      personaInput.readOnly = !!owner?.fileRead;
      const draft = owner?.slotDraft;
      slotInfo.hidden = !draft;
      slotInfo.textContent = isBackup(draft) ? `整槽备份 · ${draft.count ? '最近 ' + draft.count + ' 篇日记' : '无日记'} · 沿用已启用世界书` : '';
      if (draft?.tavernCard) {
        slotInfo.textContent += (isBackup(draft) ? '。' : '') + '酒馆角色卡 · 修改后仅使用文本人设';
      }
      applyPersona.textContent = isBackup(draft) ? '使用此槽位' : '使用此人设';
      applyPersona.disabled = personaInput.readOnly || !personaInput.value.trim();
      list.hidden = editing || !chatting;
      form.closest('footer').hidden = editing;
      input.readOnly = !!owner?.pending;
      send.disabled = !owner || !chosenPersona() || !input.value.trim() || editing || !!owner.pending;
    }

    function paintEdit() {
      editInput.readOnly = editCancel.disabled = !!owner?.pending;
      const original = owner?.editTarget && selected(owner.editTarget).content;
      editSave.disabled = editInput.readOnly || !editInput.value.trim() || editInput.value.trim() === original;
    }

    function openEdit(group, text = selected(group).content, failure = '') {
      owner.editTarget = group;
      editInput.value = text;
      editError.textContent = failure;
      paintEdit();
      editDialog.showModal();
      editInput.focus();
    }

    function closeEdit() {
      if (owner) owner.editTarget = null;
      editDialog.close();
      editInput.value = editError.textContent = '';
    }

    function clear() {
      owner?.loading?.abort();
      owner?.pending?.controller.abort();
      if (editDialog.open) closeEdit();
      owner = null;
      list.replaceChildren();
      input.value = personaInput.value = status.textContent = fileInput.value = '';
      fileStatus.textContent = fileHint;
      paint();
    }

    function dismiss() {
      clear();
      dialog.close();
      if (entry.isConnected && !entry.hidden) entry.focus({ preventScroll: true });
    }

    function navigateBack() {
      if (!owner?.editing) return dismiss();
      owner.editing = false;
      owner.fileRead = null;
      owner.slotDraft = null;
      owner.originalText = '';
      personaInput.value = fileInput.value = '';
      paint();
      insert.focus({ preventScroll: true });
    }

    function bubble(role, content, group) {
      const row = document.createElement('article');
      row.className = 'temporary-chat-row ' + role;
      row.dataset.role = role;
      const message = document.createElement('div');
      message.className = 'temporary-chat-message ' + role;
      message.textContent = content;
      if (role === 'assistant') window.MeijuTavernReading?.render(message);
      row.append(message);
      if (!group) return row;

      const actions = document.createElement('div');
      actions.className = 'temporary-chat-message-actions';
      actions.setAttribute('role', 'group');
      actions.setAttribute('aria-label', role === 'user' ? '输入操作' : '回复操作');
      const action = (name, label, accessible, activate, edge = false) => {
        const node = document.createElement('button');
        node.type = 'button';
        node.dataset.action = name;
        node.dataset.edge = String(edge);
        node.textContent = label;
        node.title = accessible;
        node.setAttribute('aria-label', accessible);
        node.disabled = edge || !!owner.pending;
        node.addEventListener('click', () => {
          if (owner && !node.disabled && !owner.pending && !editDialog.open) activate();
        });
        return node;
      };
      actions.append(role === 'user'
        ? action('edit', '编辑', '编辑这条输入', () => openEdit(group))
        : action('regenerate', '重新输出', '重新输出这条回复', () => requestReply('regenerate', '', group)));
      if (group.versions.length > 1) {
        const versions = document.createElement('span');
        versions.className = 'temporary-chat-versions';
        const count = document.createElement('span');
        count.textContent = `${group.index + 1} / ${group.versions.length}`;
        count.setAttribute('role', 'status');
        count.setAttribute('aria-label', `第 ${group.index + 1} 版，共 ${group.versions.length} 版`);
        const step = (delta, name) => {
          const index = activeGroups(owner.root).indexOf(group);
          const view = messageView(index, name);
          group.index += delta;
          status.textContent = '';
          renderMessages(view);
        };
        versions.append(action('prev', '‹', '上一版', () => step(-1, 'prev'), group.index === 0), count,
          action('next', '›', '下一版', () => step(1, 'next'), group.index === group.versions.length - 1));
        actions.append(versions);
      }
      row.append(actions);
      return row;
    }

    function messageView(index, action) {
      return { index, action, top: list.scrollTop, y: list.children[index]?.getBoundingClientRect().top };
    }

    function renderMessages(view) {
      const groups = activeGroups(owner.root).slice(view.index);
      while (list.childElementCount > view.index) list.lastElementChild.remove();
      list.append(...groups.map(group => bubble(group.role, selected(group).content, group)));
      const anchor = list.children[view.index];
      list.scrollTop = view.top;
      if (anchor && view.y !== undefined) list.scrollTop += anchor.getBoundingClientRect().top - view.y;
      const focus = anchor?.querySelector(`button[data-action="${view.action}"]:enabled`) ?? anchor?.querySelector('button:enabled');
      focus?.focus({ preventScroll: true });
    }

    function lockMessageActions(locked) {
      for (const node of list.querySelectorAll('button[data-action]')) node.disabled = locked || node.dataset.edge === 'true';
    }

    entry.addEventListener('click', async () => {
      if (dialog.open) return;
      clear();
      const controller = new AbortController();
      const current = owner = { root: null, pending: null, slot: getSlot(), base: null, custom: '', loading: controller, editing: false };
      paint();
      dialog.showModal();
      // Keep the mobile keyboard closed until the user chooses where to type.
      if (window.MEIJU_DUAL_UI) back.focus({ preventScroll: true });
      else input.focus({ preventScroll: true });
      try {
        const persona = await loadPersona(current.slot, controller.signal);
        if (owner !== current) return;
        if (typeof persona !== 'string' || !persona.trim()) throw new Error('当前人设不可用');
        current.base = persona;
      } catch (error) {
        if (owner === current && !current.custom) status.textContent = error.message || '当前人设暂未读取';
      } finally {
        if (owner === current) { current.loading = null; paint(); }
      }
    });
    back.addEventListener('click', navigateBack);
    dialog.addEventListener('cancel', event => {
      // A file input also emits a bubbling cancel when its picker is dismissed.
      if (event.target !== dialog) return;
      event.preventDefault();
      navigateBack();
    });
    dialog.addEventListener('close', () => { if (!dialog.open) clear(); });
    window.addEventListener('pagehide', () => { if (dialog.open) dismiss(); });

    insert.addEventListener('click', () => {
      if (!owner || owner.root || owner.pending) return;
      owner.editing = true;
      owner.slotDraft = owner.slotImport;
      personaInput.value = owner.custom;
      owner.originalText = owner.slotDraft?.tavernCard ? owner.custom : '';
      fileStatus.textContent = fileHint;
      paint();
      chooseFile.focus({ preventScroll: true });
    });
    chooseFile.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const current = owner;
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!current?.editing || !file) return;
      const read = current.fileRead = {};
      const ownsEditor = () => owner === current && current.editing && current.fileRead === read;
      fileStatus.textContent = '正在读取文件';
      paint();
      try {
        const imported = await readPersonaFile(file);
        if (!ownsEditor()) return;
        personaInput.value = imported.text;
        current.slotDraft = imported.slot ?? null;
        current.originalText = imported.slot?.tavernCard ? personaInput.value.trim() : '';
        fileStatus.textContent = file.name;
      } catch (error) {
        if (ownsEditor()) fileStatus.textContent = error.message || '无法读取此文件';
      } finally {
        if (ownsEditor()) { current.fileRead = null; paint(); }
      }
    });
    personaInput.addEventListener('input', paint);
    editor.addEventListener('submit', event => {
      event.preventDefault();
      const persona = personaInput.value.trim();
      if (!owner?.editing || owner.fileRead || !persona) return;
      owner.custom = persona;
      owner.slotImport = owner.slotDraft;
      // A manually edited profile replaces the structured card. A backup still carries its diary.
      if (owner.slotDraft?.tavernCard && persona !== owner.originalText) {
        const { diary, count } = owner.slotDraft;
        owner.slotImport = isBackup(owner.slotDraft) ? { diary, count, profile: {} } : null;
      }
      owner.slotDraft = null;
      owner.originalText = '';
      status.textContent = '';
      owner.editing = false;
      personaInput.value = '';
      paint();
      input.focus({ preventScroll: true });
    });
    reset.addEventListener('click', () => {
      if (!owner?.editing) return;
      owner.custom = '';
      owner.slotImport = null;
      if (!owner.base && !owner.loading) status.textContent = '当前人设暂未读取';
      navigateBack();
    });

    async function requestReply(action, text, group) {
      const current = owner;
      const persona = chosenPersona();
      if (!current || current.editing || current.pending || !persona) return;
      const groups = activeGroups(current.root);
      const index = group ? groups.indexOf(group) : groups.length;
      if (index < 0) return;
      const regenerate = action === 'regenerate';
      const editing = action === 'edit';
      if (regenerate) text = selected(groups[index - 1]).content;
      if (!text || editing && text === selected(group).content) return;
      const prefixEnd = regenerate ? index - 1 : index;
      const prefix = groups.slice(Math.max(0, prefixEnd - 22), prefixEnd)
        .map(item => ({ role: item.role, content: selected(item).content }));
      const controller = new AbortController();
      const view = group && messageView(index, action);
      const regenerating = regenerate && list.children[index]?.querySelector('[data-action="regenerate"]');
      const preview = editing && list.children[index]?.querySelector('.temporary-chat-message');
      current.pending = { controller };
      if (editing) {
        closeEdit();
        if (preview) preview.textContent = text;
      }
      lockMessageActions(true);
      if (regenerating) {
        regenerating.textContent = '正在输出…';
        regenerating.setAttribute('aria-busy', 'true');
      }
      if (!group) input.value = '';
      status.textContent = group ? '正在重新生成…' : '正在回复…';
      paint();
      const sent = !group && bubble('user', text);
      if (sent) { list.append(sent); list.scrollTop = list.scrollHeight; }
      let committed = false, editFailure = '', response;
      try {
        response = await reply(context(prefix, text), controller.signal, current.slot, persona, current.slotImport,
          regenerate ? 'regenerate' : 'normal', !current.custom);
        const result = cleanReply(typeof response === 'string' ? response : response?.text);
        if (owner !== current || !dialog.open) return;
        if (!result) throw new Error('模型没有返回正文');
        if (group) {
          const version = regenerate ? { content: result, next: null }
            : { content: text, next: groupFor('assistant', result) };
          group.index = group.versions.push(version) - 1;
        } else {
          const next = groupFor('user', text, groupFor('assistant', result));
          if (groups.length) selected(groups.at(-1)).next = next;
          else current.root = next;
        }
        committed = true;
        status.textContent = '';
      } catch (error) {
        if (owner !== current || !dialog.open) return;
        if (sent) { sent.remove(); input.value = text; }
        const failure = error.message || '这条消息未发送成功，请重试';
        status.textContent = editing ? '' : failure;
        if (editing) {
          if (preview) preview.textContent = selected(group).content;
          editFailure = failure;
        }
      } finally {
        if (owner === current && dialog.open) {
          current.pending = null;
          paint();
          lockMessageActions(false);
          if (editFailure) openEdit(group, text, editFailure);
          if (regenerating) {
            regenerating.textContent = '重新输出';
            regenerating.removeAttribute('aria-busy');
          }
          if (committed && group) renderMessages(view);
          else if (committed) {
            const user = groups.length ? selected(groups.at(-1)).next : current.root;
            const answer = selected(user).next;
            sent.replaceWith(bubble('user', text, user), bubble('assistant', selected(answer).content, answer));
            list.scrollTop = list.scrollHeight;
          }
          if (committed && response?.outcome === 'ok') onReply?.();
        }
      }
    }

    input.addEventListener('input', paint);
    form.addEventListener('submit', event => {
      event.preventDefault();
      requestReply('send', input.value.trim());
    });
    editInput.addEventListener('input', paintEdit);
    editCancel.addEventListener('click', closeEdit);
    editDialog.addEventListener('cancel', event => {
      event.preventDefault();
      if (!owner?.pending) closeEdit();
    });
    editDialog.querySelector('form').addEventListener('submit', event => {
      event.preventDefault();
      if (owner?.editTarget) requestReply('edit', editInput.value.trim(), owner.editTarget);
    });
    clear();
    return entry;
  }
  window.MeijuTemporaryChat = { mount };
})();
