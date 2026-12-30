/* Desktop host for the shared Tavern dialogs. Only the desktop API writes slots
   and presets. Never put a transcript in browser storage or in the slot list. */
(function () {
  'use strict';
  if (!window.MeijuMobileTavern || !window.MeijuTavernCard) return;
  const { names, greetings, bookFor } = window.MeijuMobileTavern;
  let active, opening = false;

  function profileText(data, user) {
    const context = names(data, user);
    const labels = { name: '姓名', age: '年龄', tags: '标签', description: '角色描述', personality: '性格',
      scenario: '场景', mes_example: '对话示例', characters: '角色', roles: '身份', diary_rules: '日记规则',
      diary_author: '日记作者', diary_authors: '日记作者', system_prompt: '系统提示词',
      post_history_instructions: '历史消息后的指令' };
    return Object.keys(labels)
      .filter(key => data[key] != null && data[key] !== '' && (!Array.isArray(data[key]) || data[key].length))
      .map(key => labels[key] + '：' + (typeof data[key] === 'string'
        ? window.MeijuTavernCard.expand(data[key], context) : JSON.stringify(data[key])))
      .join('\n\n');
  }

  // The shared editor calls library('save') just before select() or createSlot().
  // Keep that write local to this dialog so both changes can commit together.
  async function library(action, id, preset) {
    const host = active;
    if (action === 'list') return (await host.api('/tavern/presets')).entries;
    if (action === 'save') {
      host.pending = { id, preset };
      return;
    }
    if (action !== 'delete') throw new Error('未知的预设操作');
    if (host.view === 'import') {
      // Rollback in the ZIP importer only ever discards an uncommitted draft.
      host.pending = null;
      return;
    }
    if (host.view !== 'presets') throw new Error('请在预设管理中删除');
    host.assertSlot();
    await host.api('/tavern/presets/' + encodeURIComponent(id) + '/delete', { confirmed: true });
    // For the active preset the shared editor follows up with select('').
    if (id !== host.current.presetId) await host.afterSave(host.onChange);
  }

  async function select(presetId, preset, slot) {
    const host = active;
    host.assertSlot();
    if (slot !== host.current.slot) throw new Error('请在原槽位选择预设');
    const saved = host.pending?.id === presetId ? preset : undefined;
    await host.api(host.path + '/preset', { presetId, preset: saved });
    await host.afterSave(host.onChange);
  }

  async function createSlot(name, draft) {
    const host = active;
    host.assertSlot();
    const preset = host.pending?.id === draft.presetId ? host.pending?.preset : undefined;
    const result = await host.api('/tavern/import', { name, draft, preset });
    await host.afterSave(() => host.onCreated(result));
  }

  // The UI scripts capture these two host interfaces when they load.
  window.MeijuMobileTavern = Object.freeze({
    sharedPreset: '电脑', names, greetings, bookFor, profileText, current: () => active?.current, library, select
  });
  window.MeijuMobileHome = Object.freeze({ createSlot, lastTavernRecall: () => active?.current.recall });

  const files = {
    card: ['.png,.json,.txt,.md,.markdown'],
    import: ['.json,.jsonl,.zip', '.png,.json,.txt,.md,.markdown', '.json', '.json'],
    presets: ['.json']
  };
  function prepareDialog(dialog, host) {
    dialog.addEventListener('close', () => {
      if (active === host) active = null;
    }, { once: true });
    dialog.querySelectorAll('input[type=file]').forEach((input, i) => {
      input.accept = files[host.view]?.[i] || '';
    });
    if (host.view === 'presets') {
      const { slot, missingPreset, preset } = host.current;
      dialog.querySelector('.mt-body > p').textContent = missingPreset
        ? slot + ' · 电脑上未找到关联预设，暂用栖默认。可重新导入原预设。'
        : '电脑所有槽位共用「' + (preset?.name || '栖默认') + '」。启用后自动记住，重启后继续使用。';
    }
    if (host.view === 'card' || host.view === 'import') {
      const label = document.createElement('span');
      label.className = 'mt-desktop-scope';
      label.textContent = '新建独立聊天空间，随进度同步到手机';
      dialog.querySelector('header').append(label);
    }
  }

  function create({ api, getSlot, getSessionId, onCreated, onChange, toast }) {
    async function open(view) {
      if (opening || active) return;
      const slot = getSlot(), sessionId = getSessionId();
      if (!slot && (view === 'presets' || view === 'history')) throw new Error('请先选择槽位');
      const path = slot && '/tavern/slots/' + encodeURIComponent(slot.id);
      const query = new URLSearchParams();
      if (sessionId) query.set('sessionId', sessionId);
      if (view === 'history') query.set('history', '1');
      const assertSlot = () => {
        if (getSlot()?.id !== slot?.id || getSessionId() !== sessionId) throw new Error('会话已切换，请重新打开');
      };
      opening = true;
      try {
        const current = path ? await api(path + (query.size ? '?' + query : '')) : {};
        assertSlot();
        if (view === 'history' && !current.archive) throw new Error('当前槽位没有酒馆存档');
        current.slot = current.slotName || slot?.name || '当前';
        current.presetId ||= '';
        const host = active = {
          api, current, view, path, assertSlot, onChange, onCreated,
          async afterSave(update) {
            // Refresh failures must not invite a second import of a committed slot.
            try { await update(); }
            catch (error) { toast('已保存，请刷新页面。' + error.message); }
          }
        };
        const panels = {
          card: window.MeijuMobileTavernUI.openCard,
          presets: window.MeijuMobileTavernUI.openPresets,
          import: window.MeijuTavernHistoryUI.openImport,
          history: window.MeijuTavernHistoryUI.openHistory
        };
        panels[view]();
        prepareDialog(document.querySelector('dialog.mj-tavern[open]'), host);
      } catch (error) {
        document.querySelector('dialog.mj-tavern[open]')?.close();
        active = null;
        throw error;
      } finally { opening = false; }
    }
    return {
      openCard: () => open('card'), openPresets: () => open('presets'),
      openImport: () => open('import'), openHistory: () => open('history')
    };
  }
  window.MeijuDesktopTavern = Object.freeze({ create });
})();
