/* Native file chooser, card preview and shared preset selection. */
(function () {
  'use strict';
  const tavern = window.MeijuMobileTavern;
  if (!tavern || window.MeijuMobileTavernUI) return;
  const newId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8,'0')).join('');

  function element(tag, content, style) {
    const el = document.createElement(tag);
    if (content != null) el.textContent = content;
    if (style) el.className = style;
    return el;
  }
  function button(text, click, style) {
    const node = element('button', text, style);
    node.type = 'button'; node.onclick = click;
    return node;
  }
  function field(title, control) {
    const label = element('label', null, 'mt-field');
    label.append(element('span', title), control);
    return label;
  }
  function select(rows, value) {
    const node = element('select');
    for (const [id, label] of rows) node.add(new Option(label, id));
    node.value = value;
    return node;
  }
  function choices(entries) {
    return [['', '栖默认'], ...entries.map(entry => [entry.id, entry.preset.name])];
  }
  function input(value, type = 'text') {
    const node = element('input'); node.type = type;
    if (type === 'checkbox') node.checked = value;
    else node.value = value ?? '';
    return node;
  }

  function panel(title, id) {
    const dialog = element('dialog', null, 'mj-tavern');
    dialog.id = id;
    dialog.setAttribute('aria-label', title);
    const top = element('header');
    const close = button('返回', () => dialog.close());
    top.append(close, element('h2', title));
    const body = element('div', null, 'mt-body'), actions = element('footer');
    const error = element('p', '', 'mt-error');
    error.setAttribute('role','alert');
    dialog.append(top, body, error, actions);
    const busy = () => dialog.hasAttribute('aria-busy');
    function run(fn) {
      return async () => {
        if (busy() || !dialog.open) return;
        dialog.setAttribute('aria-busy', 'true'); error.textContent = '';
        try { await fn(); }
        catch (e) { error.textContent = e.message || '操作失败，请重试'; }
        finally { dialog.removeAttribute('aria-busy'); }
      };
    }
    dialog.oncancel = event => { if (busy()) event.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
    function choose(label, onFile) {
      const file = input('', 'file');
      // The Android bridge forwards just the first accept type. JSON and PNG
      // can arrive as application/octet-stream, so inspect the chosen file.
      file.hidden = true; file.accept = '*/*';
      file.setAttribute('aria-label', label);
      file.onchange = run(async () => {
        const picked = file.files?.[0]; file.value = '';
        if (picked) await onFile(picked);
      });
      dialog.append(file);
      return button(label, () => { error.textContent = ''; file.click(); }, 'mt-secondary');
    }
    return {dialog, body, actions, run, choose, error};
  }

  function openCard() {
    const {dialog, body, actions, run, choose} = panel('导入角色卡', 'mj-tavern-card');
    const intro = element('p', '选择酒馆导出的 PNG 原图、JSON 角色卡，或 TXT、MD 人设文件。角色将使用新的空槽位，聊天与日记单独保存。');
    const preview = element('div', null, 'mt-preview');
    const picker = choose('选择角色卡文件', async file => {
      const card = await window.MeijuTavernCard.read(file);
      const entries = await tavern.library('list');
      const user = input(tavern.current()?.user === '用户' ? '' : tavern.current()?.user);
      user.placeholder = '用户'; user.maxLength = 64;
      const preset = select(choices(entries), tavern.current()?.presetId || '');
      const data = card.data;
      const list = tavern.greetings(data);
      const greeting = select([...list.map((_, i) => [String(i), '开场白 ' + (i+1) + ' / ' + list.length]), ['-1','我先开口']], list.length ? '0' : '-1');
      const excerpt = element('blockquote');
      function refresh() {
        const context = tavern.names(data, user.value);
        excerpt.textContent = window.MeijuTavernCard.expand(list[greeting.value] || '', context);
        excerpt.hidden = !excerpt.textContent;
        excerpt.scrollTop = 0;
      }
      user.oninput = greeting.onchange = refresh;
      const title = element('h3', data.name);
      const about = element('details');
      about.append(element('summary', '查看角色设定'), element('p', [data.description, data.personality, data.scenario, data.creator_notes]
        .filter(Boolean).join('\n\n') || tavern.profileText(data), 'mt-text'));
      preview.replaceChildren(title, about, field('我的称呼', user), field(tavern.sharedPreset ? '对话预设（应用到' + tavern.sharedPreset + '所有槽位）' : '对话预设', preset));
      let book;
      try {
        const checked = tavern.bookFor(data, user.value);
        if (checked?.entries.length) {
          book = input(true, 'checkbox');
          preview.append(field('内嵌世界书 · ' + checked.entries.length + ' 条', book));
        }
        if (checked?.skipped) preview.append(element('p', '另有 ' + checked.skipped + ' 条超过单条导入上限或缺少正文。原卡会完整保留，这些条目不参与聊天。'));
      } catch (e) {
        preview.append(element('p', '此卡的世界书无法载入，将只使用角色设定。' + e.message, 'mt-error'));
      }
      preview.append(field('首次对话', greeting), excerpt);
      refresh();
      intro.hidden = true; picker.textContent = '更换文件';
      body.scrollTop = 0;
      actions.replaceChildren(picker, button('新建槽位并聊天', run(async () => {
        await window.MeijuMobileHome.createSlot(card.name, {data, spec:card.raw?.spec, user:user.value, greeting:Number(greeting.value),
          presetId:preset.value, withBook:!!book?.checked});
        dialog.close();
      }), 'mt-save'));
    });
    body.append(intro, preview); actions.append(picker);
  }

  const sampleKeys = [
    ['temperature','温度',0,2], ['top_p','Top P',0,1], ['max_tokens','回复上限 · tokens',1,131072],
    ['frequency_penalty','频率惩罚',-2,2], ['presence_penalty','存在惩罚',-2,2]
  ];
  function samplingEditor(preset) {
    const box = element('details');
    box.append(element('summary','采样参数'));
    const group = element('div', null, 'mt-sampling');
    for (const [key,label,min,max] of sampleKeys) {
      const control = input(preset.sampling[key], 'number');
      control.min = min; control.max = max; control.step = key === 'max_tokens' ? '1' : 'any';
      control.placeholder = '跟随模型'; control.name = key;
      control.oninput = () => {
        if (control.value === '') delete preset.sampling[key];
        else preset.sampling[key] = Number(control.value);
      };
      group.append(field(label, control));
    }
    box.append(group);
    return box;
  }
  function promptEditor(preset) {
    const block = element('section');
    const title = element('h3');
    const size = element('p');
    const list = element('div', null, 'mt-order');
    function count() {
      const enabled = preset.prompts.filter(p => p.enabled);
      title.textContent = '提示词  ' + enabled.length + ' / ' + preset.prompts.length;
      const chars = enabled.reduce((n,p) => n + p.content.length, 0);
      size.textContent = '已启用正文约 ' + chars.toLocaleString('zh-CN') + ' 字' +
        (chars > 32000 ? '，可能挤占聊天上下文，建议关闭较长的条目' : '');
    }
    function render() {
      list.replaceChildren();
      for (const [index, item] of preset.prompts.entries()) {
        const row = element('div', null, 'mt-item');
        const details = element('details'), toggle = input(item.enabled, 'checkbox');
        const summary = element('summary', item.name);
        toggle.setAttribute('aria-label', '启用 ' + item.name);
        toggle.onchange = () => { item.enabled = toggle.checked; count(); };
        details.append(summary);
        // Some Tavern presets have hundreds of entries. Create editors on demand.
        details.ontoggle = () => {
          if (!details.open || details.children.length > 1) return;
          const content = element('div', null, 'mt-content');
          if (!item.marker) {
            const name = input(item.name);
            name.oninput = () => { item.name = name.value; summary.textContent = item.name || '未命名提示词'; };
            const role = select([['system','系统'],['user','用户'],['assistant','角色']], item.role);
            role.onchange = () => { item.role = role.value; };
            const text = element('textarea'); text.value = item.content;
            text.rows = 5; text.setAttribute('aria-label', '提示词正文');
            text.oninput = () => { item.content = text.value; count(); };
            content.append(field('名称', name), field('发送身份',role), text);
          }
          const move = step => {
            preset.prompts.splice(index, 1);
            preset.prompts.splice(index + step, 0, item);
            render();
            list.children[index + step].querySelector('details').open = true;
            list.children[index + step].scrollIntoView({block:'nearest'});
          };
          const controls = element('div', null, 'mt-tools');
          if (index) controls.append(button('上移', () => move(-1)));
          if (index < preset.prompts.length-1) controls.append(button('下移', () => move(1)));
          if (!item.marker) controls.append(button('移除', () => { preset.prompts.splice(index,1); render(); },'mt-danger'));
          if (item.marker) content.append(element('p', '发送时填入对应的对话内容'));
          else if (item.injection_position) content.append(element('p', item.injection_position === 1 ? '在历史深度 ' + item.injection_depth + ' 插入' : '附加到指定消息'));
          content.append(controls);
          details.append(content);
        };
        row.append(details, toggle); list.append(row);
      }
      count();
    }
    const plus = button('添加提示词', () => {
      const id = newId();
      preset.prompts.push({identifier:id, name:'自定义提示词 ' + (preset.prompts.length+1), role:'system', content:'', enabled:true});
      render();
      const last = list.lastElementChild;
      last.querySelector('details').open = true;
      last.scrollIntoView({block:'center'});
    }, 'mt-secondary');
    block.append(title, size, list, plus); render();
    return block;
  }

  function openPresets() {
    const {dialog, body, actions, run, choose, error} = panel('酒馆预设', 'mj-tavern-presets');
    const current = tavern.current();
    const slot = current.slot;
    const scope = element('p', (tavern.sharedPreset ? tavern.sharedPreset + '所有槽位共用' : '槽位 ' + slot + ' · ') +
      '「' + (current.preset?.name || '栖默认') + '」。启用后自动记住。');
    const editor = element('div', null, 'mt-preview');
    let entries, menu, id, draft;
    const create = button('新建预设', () => show('', {name:'我的预设', prompts:[], sampling:{}}), 'mt-secondary');
    function show(selected, incoming) {
      error.textContent = '';
      id = selected;
      draft = incoming || (id ? structuredClone(entries.find(entry => entry.id === id).preset) : null);
      menu.value = incoming ? 'draft' : id;
      menu.querySelector('[value="draft"]').hidden = !incoming;
      editor.replaceChildren(); actions.replaceChildren();
      body.scrollTop = 0;
      if (draft) {
        const name = input(draft.name);
        name.oninput = () => { draft.name = name.value; };
        editor.append(field('预设名称',name));
        if (id) editor.append(element('p', tavern.sharedPreset
          ? '选择后点“保存并启用”即可切换。想保留原版，可用“另存并启用”。'
          : '修改会应用到使用这份预设的所有槽位。只改当前槽位时，可用“另存并启用”。'));
        editor.append(samplingEditor(draft), promptEditor(draft));
        if (id) {
          const remove = button('删除预设', run(async () => {
            if (!remove.dataset.confirmed) {
              remove.dataset.confirmed = 'yes';
              remove.textContent = '确认从本机删除';
              error.textContent = '使用这份预设的槽位会恢复栖默认';
              return;
            }
            await tavern.library('delete',id);
            if (id === current.presetId) await tavern.select('', null, slot);
            dialog.close();
          }), 'mt-danger');
          editor.append(remove);
        }
      } else editor.append(element('p','沿用当前人设、日记与世界书。导入酒馆的聊天补全预设后，可以逐条查看、调整顺序或关闭提示词。'));
      const save = copy => run(async () => {
        if (draft) {
          if (!draft.name.trim()) throw new Error('请填写预设名称');
          const invalid = editor.querySelector('input:invalid');
          if (invalid) { invalid.focus(); throw new Error('请检查采样参数的范围'); }
          const key = copy || !id ? newId() : id;
          if (copy && entries.find(row => row.id === id)?.preset.name === draft.name) draft.name += ' 副本';
          await tavern.library('save', key, draft);
          await tavern.select(key, draft, slot);
        } else await tavern.select('', null, slot);
        dialog.close();
      });
      if (id) actions.append(button('另存并启用',save(true),'mt-secondary'));
      actions.append(button(draft ? '保存并启用' : '使用栖默认',save(false),'mt-save'));
    }
    body.append(scope);
    run(async () => {
      entries = await tavern.library('list');
      // Do not expose the file input until the preset library is ready.
      const picker = choose('导入 JSON', async file => {
        const draft = window.MeijuTavernPreset.parse(window.MeijuTavernCard.decode(new Uint8Array(await file.arrayBuffer())), file.name);
        show('', draft);
      });
      menu = select([...choices(entries), ['draft', '新预设 · 未保存']], current.presetId);
      menu.querySelector('[value="draft"]').disabled = true;
      menu.onchange = () => show(menu.value);
      const tools = element('div', null, 'mt-tools');
      tools.append(picker, create);
      body.append(field('选择预设', menu), tools, editor);
      show(current.presetId);
    })();
  }
  window.MeijuMobileTavernUI = {openCard, openPresets, kit:{element, button, field, select, choices, input, panel, newId}};
})();
