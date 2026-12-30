/* Import is a preview until the last tap. All content, including HTML-like
   text in cards, transcripts and memory notes, is displayed as plain text. */
(function () {
  'use strict';
  if (window.MeijuTavernHistoryUI) return;
  const tavern = window.MeijuMobileTavern, history = window.MeijuTavernHistory;
  const {element,button,field,select,choices,input,panel,newId} = window.MeijuMobileTavernUI.kit;
  const number = n => n.toLocaleString('zh-CN');
  const floor = n => n < 0 ? '尚未总结' : '第 ' + n + ' 层';
  const who = (row, archive) => row.role === 'user' ? archive.user || '我' : archive.character || '角色';
  const excerpt = (s, n = 130) => s.length > n ? '…' + s.slice(1-n) : s;
  function range(item) {
    if (item.foreign) return '其他存档';
    if (!Number.isInteger(item.end)) return '';
    if (!Number.isInteger(item.start) || item.start === item.end) return floor(item.end);
    return '第 ' + item.start + '–' + item.end + ' 层';
  }
  function line(label, value) {
    const row = element('div',null,'mh-line');
    row.append(element('span',label),element('strong',value));
    return row;
  }
  function fold(label, content) {
    const node = element('details');
    node.append(element('summary',label),element('div',content,'mh-copy'));
    return node;
  }
  function openImport() {
    const {dialog,body,actions,run,choose} = panel('从酒馆续聊','mj-history-import');
    let archive, card, entries, preset, extra = [], warnings = [], embedded = null;
    const intro = element('div',null,'mh-intro');
    intro.append(element('h3','接着上次的话聊'),
      element('p','选择 JSON 或 JSONL 聊天记录，可选配原角色卡。也可以选择含一份聊天的 ZIP，角色卡、预设和世界书都可选。'),
      line('保存在新槽位','当前分支原文和总结'),
      line('每轮发给模型','近期对话和相关旧事'));
    const preview = element('div',null,'mt-preview');
    const picker = choose('选择 JSON、JSONL 或 ZIP', async file => {
      const header = new Uint8Array(await file.slice(0,4).arrayBuffer());
      const zip = /\.zip$/i.test(file.name) || header[0] === 80 && header[1] === 75;
      const batch = zip ? await window.MeijuTavernBundle.read(file) : {
        chat:window.MeijuTavernCard.decode(new Uint8Array(await file.arrayBuffer())), books:[], warnings:[]
      };
      const parsed = window.MeijuTavernArchive.parse(batch.chat);
      if (!parsed.rows.length) throw new Error('存档里没有可继续的聊天消息');
      entries = await tavern.library('list');
      archive = parsed; card = batch.card; preset = batch.preset;
      extra = batch.books || []; warnings = batch.warnings || [];
      if (!card) {
        let value;
        try { value=JSON.parse(batch.chat); } catch { /* JSONL */ }
        const source=value?.data || value;
        const embedded=source?.card || source?.character_card || (typeof source?.character==='object' && source.character);
        if(embedded) card=window.MeijuTavernCard.parse(embedded,archive.character);
      }
      if (!card && tavern.current()?.data && archive.character === tavern.current().data.name)
        card = {data:tavern.current().data, name:tavern.current().data.name};
      intro.hidden = true; picker.textContent = '换存档';
      preview.replaceChildren();
      setup();
    });
    const cardPicker = choose('选择角色卡', async file => {
      const next = await window.MeijuTavernCard.read(file);
      card = next; showCard();
    });
    const presetPicker = choose('添加预设',async file=>{
      preset = window.MeijuTavernPreset.parse(window.MeijuTavernCard.decode(new Uint8Array(await file.arrayBuffer())),file.name);
      showPresets('pack');
    });
    const bookPicker = choose('添加世界书',async file=>{
      let raw;
      try { raw = JSON.parse((window.MeijuTavernCard.decode(new Uint8Array(await file.arrayBuffer()))).replace(/^\uFEFF/,'')); }
      catch (_) { throw new Error('请选择酒馆世界书 JSON'); }
      const source = raw?.character_book ?? raw?.data?.character_book ?? (raw?.data?.entries ? raw.data : raw);
      if (!Array.isArray(source) && !source?.entries) throw new Error('文件中没有世界书条目');
      const item = {...(Array.isArray(source)?{entries:source}:source),name:source.name || file.name.replace(/\.json$/i,'')};
      if (extra.length + Number(!!embedded) >= 32) throw new Error('当前槽位最多支持 32 本世界书');
      if (!tavern.bookFor({name:card?.name || '角色',character_book:item},user.value)) throw new Error('世界书没有可用的条目');
      extra.push(item); showBooks();
    });
    const cardRow = element('div',null,'mh-card'), bookList = element('div',null,'mh-books');
    const user = input(''); user.maxLength = 64; user.placeholder = '用户';
    const presetRow = element('div'), boundary = input('', 'number');
    const match = element('p'), notice = element('p'), stats = element('div',null,'mh-stats');
    const last = element('blockquote'), advice = element('p'), caution = element('p');
    const apply = button('导入新槽位',run(commit),'mt-save');
    let menu, bookToggle, selectedBooks = [];
    function showCard() {
      const title = element('strong',card?.name || (archive.character || '角色')+' · 沿用聊天记录，可补充角色卡');
      cardPicker.textContent = card ? '更换角色卡' : '选择角色卡';
      cardRow.replaceChildren(title,cardPicker);
      const here = tavern.current()?.data;
      if (!card && here) cardRow.append(button('使用当前角色卡 · '+here.name,()=>{
        card = {data:here,name:here.name}; showCard();
      }));
      match.hidden = !(card && archive.character && card.name !== archive.character);
      match.textContent = '存档中的角色名为“' + archive.character + '”，请确认与所选卡片相符。';
      caution.textContent = ''; embedded = null;
      try { if (card) embedded = tavern.bookFor(card.data, user.value); }
      catch (e) { caution.textContent = '将跳过无法读取的内嵌世界书。' + e.message; }
      showBooks();
      apply.disabled = !archive;
    }
    function showPresets(value) {
      const rows = choices(entries);
      if (preset) rows.splice(1,0,['pack',preset.name + ' · 文件']);
      menu = select(rows,value);
      const size = element('p');
      function paintSize() {
        const active = menu.value === 'pack' ? preset : entries.find(e=>e.id === menu.value)?.preset;
        const chars = active?.prompts.reduce((n,p)=>n+(p.enabled ? p.content.length : 0),0) || 0;
        size.hidden = !chars;
        size.textContent = '启用的预设正文约 ' + number(chars) + ' 字' + (chars > 32000 ? '，较长的预设可能挤占对话空间' : '');
      }
      menu.onchange = paintSize; paintSize();
      presetRow.replaceChildren(field(tavern.sharedPreset ? '对话预设（应用到' + tavern.sharedPreset + '所有槽位）' : '对话预设',menu),size);
    }
    function showBooks() {
      bookList.replaceChildren(); bookToggle = null;
      if (embedded) {
        bookToggle = input(true,'checkbox');
        bookList.append(field('内嵌世界书 · '+embedded.entries.length+' 条',bookToggle));
      }
      let skipped = embedded?.skipped || 0;
      selectedBooks = extra.map((book,index)=>{
        const toggle = input(true,'checkbox');
        const info = tavern.bookFor({name:card?.name || '角色',character_book:book},user.value);
        skipped += info?.skipped || 0;
        bookList.append(field(book.name || '世界书 '+(index+1),toggle));
        return toggle;
      });
      if (skipped) bookList.append(element('p',skipped+' 条过长或缺少正文，原文保留，不参与匹配。'));
    }
    function refresh() {
      const value = boundary.valueAsNumber;
      if (!Number.isInteger(value) || value < -1 || value > history.lastFloor(archive)) {
        notice.textContent = '请填写 -1 到 '+history.lastFloor(archive)+' 之间的整数';
        return false;
      }
      const view = history.preview(archive,value);
      stats.replaceChildren(
        line('本机保留',number(archive.rows.length)+' 条原文'),
        line('柚月记忆',number(archive.summaries.length)+' 条总结'),
        line('连续总结至',floor(value)),
        line('末段未总结',number(view.recent)+' 条'));
      const messages = [...new Set([...warnings,...(archive.warnings||[]), ...view.warnings])];
      notice.textContent = messages.join(' ');
      notice.hidden = !messages.length;
      const ending = archive.rows.at(-1);
      const endingText = ending.role === 'assistant' || /^\s*<(?:ta|tw)_record>/i.test(ending.content)
        ? window.MeijuTavernReading?.preview(ending.content) : null;
      last.textContent = who(ending,archive)+' · '+floor(ending.floor)+'\n'+excerpt(endingText || ending.content);
      advice.textContent = (view.reprise
        ? '末尾已有总结，保留最近 '+view.shown.length+' 条衔接语气，不重复写日记。'
        : '聊天框恢复最近 '+view.shown.length+' 条，其余可在日记里查阅。') +
        ' 每轮最多带上最近 24 条对话，额外找回约 4,600 字以内的相关旧事。' +
        (ending.role === 'user' ? ' 最后是你的发言，空输入发送即可让角色回答。' : '');
      return true;
    }
    function setup() {
      body.scrollTop = 0;
      user.value = archive.user || '';
      boundary.min = '-1'; boundary.max = history.lastFloor(archive); boundary.step = '1';
      boundary.value = archive.boundary; boundary.oninput = () => {notice.hidden=false; refresh();};
      const adjust = element('details');
      adjust.append(element('summary','调整总结分界'),field('最后已总结楼层',boundary),
        element('p','按原存档的楼层编号填写。-1 表示没有已覆盖的楼层。调整后只引用范围明确且不超过分界的总结。'));
      const tools = element('div',null,'mt-tools');
      tools.append(presetPicker,bookPicker);
      showCard(); showPresets(preset ? 'pack' : tavern.sharedPreset ? tavern.current()?.presetId || '' : '');
      refresh();
      preview.replaceChildren(cardRow,match,stats,notice,adjust,last,advice,field('我的称呼',user),presetRow,bookList,caution,tools);
      actions.replaceChildren(picker,apply);
    }
    async function commit() {
      if (!archive) throw new Error('请先选择聊天记录');
      const selected=card || window.MeijuTavernCard.parse({name:archive.character||'角色',description:'根据已有对话延续人物身份、关系和说话方式。'});
      if (!refresh()) throw new Error('请检查总结分界');
      const books = extra.filter((_,i)=>selectedBooks[i].checked);
      if (books.length + Number(!!bookToggle?.checked)>32) throw new Error('请减少世界书数量');
      const archiveValue = {...archive,manualBoundary:archive.boundary !== boundary.valueAsNumber,boundary:boundary.valueAsNumber};
      const packed = menu.value === 'pack';
      const presetId = packed ? newId() : menu.value;
      const draft = {data:selected.data,spec:selected.raw?.spec,user:user.value,greeting:-1,
        archive:archiveValue,books,withBook:!!bookToggle?.checked,presetId};
      if (packed) await tavern.library('save',presetId,preset);
      try {
        await window.MeijuMobileHome.createSlot(selected.name,draft);
        dialog.close();
      } catch (e) {
        if (packed && !e.meijuSlotSaved) await tavern.library('delete',presetId).catch(()=>{});
        throw e;
      }
    }
    body.append(intro,preview);
    actions.append(picker);
  }

  const labels = {recent:'近期总结',summary:'相关总结',state:'人物与状态',open:'待续事件',quote:'原文',session:'本次会话'};
  function openHistory() {
    const archive = tavern.current()?.archive;
    if (!archive) return;
    const {body,actions} = panel('酒馆记忆','mj-history-reader');
    const tabs = element('nav',null,'mh-tabs');
    const content = element('div',null,'mt-preview');
    body.append(tabs,content);
    const recalled = window.MeijuMobileHome.lastTavernRecall();
    function note(title,copy) {
      const article = element('article');
      article.append(element('h3',title),element('div',copy,'mh-copy'));
      return article;
    }
    function showRecall() {
      const stats = element('div',null,'mh-stats');
      stats.append(line('本地原文',number(archive.rows.length)+' 条'));
      if (recalled) {
        stats.append(line('最近一次发送',recalled.turns+' 条对话 · '+number(recalled.chatChars)+' 字'),
          line('额外带入的旧事',recalled.items.length+' 段 · '+number(recalled.chars)+' 字'));
      }
      content.append(stats);
      if (!recalled) {
        content.append(element('p','还没发送新消息。试着问起一个旧称呼或一件小事，回复后回到这里，就能看到当时带给模型的片段。'));
      } else {
        if (recalled.boundary < history.lastFloor(archive))
          content.append(element('p',recalled.boundary < 0 ? '当前分支已从开头改写，原存档仅供查阅。' : '当前分支只参考原档至第 '+recalled.boundary+' 层。原档仍可完整查阅。'));
        content.append(element('p',recalled.items.length
          ? '以下为上次请求附带的历史资料。字数不含人设、预设、世界书和新日记。'
          : '上次没有找到需要补充的历史片段。'));
        for (const item of recalled.items) {
          const name = [labels[item.kind],range(item),item.title].filter(Boolean).join(' · ');
          content.append(note(name,item.content));
        }
      }
    }
    function showSummary() {
      content.append(element('p','导入时的记录单独保留，不计入每 20 篇相处日记的总结。'));
      if (archive.states.length) content.append(element('h3','人物与状态'));
      for (const s of archive.states) content.append(fold(s.title || '存档记录',s.content));
      if (!archive.summaries.length) content.append(element('p','原档没有可读取的柚月总结。仍可从原文检索旧事。'));
      for (const s of [...archive.summaries].reverse()) {
        const name = [range(s),s.title || '记忆片段'].filter(Boolean).join(' · ');
        content.append(fold(name,[s.content,s.unresolved && '待续事件\n'+s.unresolved,s.remark].filter(Boolean).join('\n\n')));
      }
    }
    function showRows() {
      const search = input('','search');
      search.placeholder = '搜索聊天原文'; search.setAttribute('aria-label','搜索聊天原文');
      const results = element('div',null,'mh-results');
      content.append(search,results);
      let rows = archive.rows, page = 0, timer;
      function render() {
        const total = rows.length, end = total-page*24, start = Math.max(0,end-24);
        results.replaceChildren();
        if (!total) results.append(element('p','没有匹配的原文'));
        for (const row of rows.slice(start,end)) {
          const article = note(who(row,archive)+' · '+floor(row.floor),row.content);
          const copy = article.lastElementChild;
          if ((row.role === 'assistant' || /^\s*<(?:ta|tw)_record>/i.test(row.content)) && window.MeijuTavernReading?.render(copy)) {
            const raw = element('div',row.content,'mh-copy');
            raw.hidden = true;
            const toggle = button('看原文',()=>{
              copy.hidden = !copy.hidden;
              raw.hidden = !copy.hidden;
              toggle.textContent = copy.hidden ? '看排版' : '看原文';
            },'mj-ta-raw');
            article.firstElementChild.append(toggle);
            article.append(raw);
            const query = search.value.trim().toLowerCase();
            if (query && !window.MeijuTavernReading.showMatch(copy,query)) toggle.click();
          }
          results.append(article);
        }
        const previous = button('更早',()=>{page++;render();body.scrollTop=0;});
        const next = button('更晚',()=>{page--;render();body.scrollTop=0;});
        previous.disabled = start===0; next.disabled = page===0;
        actions.replaceChildren(previous,element('span',total ? (start+1)+'–'+end+' / '+total : '0 条'),next);
      }
      search.oninput = ()=>{
        clearTimeout(timer);
        timer=setTimeout(()=>{
          if (!search.isConnected) return;
          const q = search.value.trim().toLowerCase();
          rows = q ? archive.rows.filter(r=>r.content.toLowerCase().includes(q)) : archive.rows;
          page = 0;render();
        },140);
      };
      render();
    }
    for (const [label,show] of [['本轮记忆',showRecall],['历史总结',showSummary],['聊天原文',showRows]]) {
      const tab = button(label,()=>{
        for (const child of tabs.children) child.setAttribute('aria-pressed',String(child===tab));
        actions.replaceChildren(); content.replaceChildren();
        body.scrollTop=0;show();
      });
      tabs.append(tab);
    }
    tabs.firstElementChild.click();
  }
  window.MeijuTavernHistoryUI = Object.freeze({openImport,openHistory});
})();
