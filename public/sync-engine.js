/* Shared by Node and the Android WebView. No network, model calls or storage writes. */
(function (root) {
  'use strict';
  const clone = value => structuredClone(value);
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, canonical(v[k])])) : v;
  const stable = v => JSON.stringify(canonical(v));
  const time = value => {
    if (value == null || value === '') return 0;
    const n = typeof value === 'number' || /^\d{10,16}$/.test(value) ? Number(value) : Date.parse(value);
    return Number.isFinite(n) && n > 0 && n <= 8640000000000000 ? n : 0;
  };
  const diaryTime = d => time(d.timestamp) || time(d.generatedAt) || time(d.createdAt) || time(d.date);
  const fingerprint = text => {
    // Four independent 32-bit hashes for portable stable IDs; equality uses the full key.
    return [2166136261, 2246822519, 3266489917, 668265263].map(seed => {
      let h = seed; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
      return (h >>> 0).toString(16).padStart(8, '0');
    }).join('');
  };
  function cleanDiary(d) { const { id, slotId, ...rest } = clone(d); return rest; }
  function diaryKey(d) {
    return stable(d.content ? [diaryTime(d), d.content] : ['empty', cleanDiary(d)]);
  }
  const ordered = list => list.slice().sort((a, b) => diaryTime(a) - diaryTime(b) || diaryKey(a).localeCompare(diaryKey(b)));
  function mergeDiaries(a = [], b = []) {
    const groups = new Map();
    for (const raw of [...a, ...b]) {
      const d = cleanDiary(raw), key = diaryKey(d), prior = groups.get(key);
      // Keep complementary metadata, resolve conflicting metadata deterministically.
      if (!prior) groups.set(key, d);
      else groups.set(key, stable(prior) < stable(d) ? { ...prior, ...d } : { ...d, ...prior });
    }
    const result = ordered([...groups.values()]), identities = new Map();
    for (const d of result) if (d.diaryId != null) {
      const identity = String(d.diaryId), key = diaryKey(d);
      if (identities.has(identity) && identities.get(identity) !== key) d.diaryId = `${identity}:lan:${fingerprint(key)}`;
      identities.set(String(d.diaryId), key);
    }
    return result;
  }
  const MEMORY_LIMIT = 120;
  // One short statement per node. Splitting is lossless; no model calls or invented facts.
  function shortStatements(content) {
    const clauses = String(content).trim().match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [];
    const result = [];
    for (const clause of clauses) {
      let rest = clause.trim();
      while (rest.length > MEMORY_LIMIT) {
        const head = rest.slice(0, MEMORY_LIMIT);
        const cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf(','), head.lastIndexOf('、'), head.lastIndexOf(' '));
        const end = cut >= MEMORY_LIMIT / 2 ? cut + 1 : MEMORY_LIMIT;
        result.push(rest.slice(0, end).trim()); rest = rest.slice(end).trim();
      }
      if (rest) result.push(rest);
    }
    return result;
  }
  function atomicRecord(record) {
    if (record.content.trim().length <= MEMORY_LIMIT && !/[\r\n]/.test(record.content.trim())) return [{ ...record, content: record.content.trim() }];
    return shortStatements(record.content).map((content, i) => ({ ...record, key: `${record.key}:part:${String(i).padStart(4, '0')}:${fingerprint(content)}`, parentKey: record.parentKey || record.key, content }));
  }
  function memoryBundle(value) {
    const records = Array.isArray(value?.records) ? value.records : [], forgotten = Array.isArray(value?.forgotten) ? value.forgotten : [];
    if (records.some(m => !m || typeof m.key !== 'string' || !m.key || typeof m.content !== 'string' || !m.content.trim() || m.content.length > 20000 || !['fact', 'event'].includes(m.kind))) throw new Error('本地记忆格式无效，未同步');
    if (forgotten.some(m => !m || typeof m.key !== 'string' || !m.key)) throw new Error('记忆删除标记无效，未同步');
    return { version: 3, records: records.filter(m => !m.key.startsWith('diary:')).map(normalizeChatRecord).filter(Boolean).flatMap(atomicRecord), forgotten };
  }
  function mergeMemories(a, b) {
    a = memoryBundle(a); b = memoryBundle(b);
    const dead = new Map(), rows = new Map();
    for (const m of [...a.forgotten, ...b.forgotten]) if (!dead.has(m.key) || time(m.timestamp) > time(dead.get(m.key).timestamp)) dead.set(m.key, clone(m));
    for (const m of [...a.records, ...b.records]) {
      if (dead.has(m.key) || m.parentKey && dead.has(m.parentKey)) continue;
      const old = rows.get(m.key);
      if (!old || time(m.timestamp) > time(old.timestamp) || time(m.timestamp) === time(old.timestamp) && stable(m) > stable(old)) rows.set(m.key, clone(m));
    }
    return { version: 3, records: [...rows.values()].sort((a, b) => time(a.timestamp) - time(b.timestamp) || a.key.localeCompare(b.key)), forgotten: [...dead.values()].sort((a, b) => a.key.localeCompare(b.key)) };
  }
  const latestFive = save => ordered(save?.data?.diary || []).slice(-5).map(d => [diaryTime(d), d.content || '']);
  const count = save => (save?.data?.diary || []).filter(d => d.content?.trim()).length;
  const gameTime = save => time(save?.data?.gameData?.timestamp);
  function meaningful(save) {
    if (!save) return null;
    const v = clone(save); delete v.timestamp; delete v.exportDate;
    if (v.data) { v.data.diary = mergeDiaries(v.data.diary || []); v.data.localMemory = mergeMemories(v.data.localMemory); }
    return v;
  }
  function compare(a, b) {
    return count(a) - count(b) || (Math.max(0, ...(a.data.diary || []).map(diaryTime)) - Math.max(0, ...(b.data.diary || []).map(diaryTime)))
      || gameTime(a) - gameTime(b) || stable(meaningful(a)).localeCompare(stable(meaningful(b)));
  }
  function mergeSaves(pc, phone, slot) {
    if (!pc && !phone) return { save: null, base: null, recentDifferent: false, addedToPC: 0, addedToPhone: 0 };
    for (const save of [pc, phone]) if (save && (save.slotId !== slot || !save.data?.gameData || !Array.isArray(save.data.diary || []))) throw new Error('同步槽位号或存档结构不匹配');
    const base = !pc ? 'phone' : !phone ? 'pc' : compare(pc, phone) >= 0 ? 'pc' : 'phone';
    const save = clone(base === 'pc' ? pc : phone);
    save.slotId = slot;
    save.data.diary = mergeDiaries(pc?.data.diary, phone?.data.diary);
    save.data.localMemory = mergeMemories(pc?.data.localMemory, phone?.data.localMemory);
    return { save, base, recentDifferent: stable(latestFive(pc)) !== stable(latestFive(phone)),
      addedToPC: save.data.diary.length - mergeDiaries(pc?.data.diary).length,
      addedToPhone: save.data.diary.length - mergeDiaries(phone?.data.diary).length };
  }
  const terms = text => [...new Set((String(text).normalize('NFKC').toLowerCase().match(/[a-z0-9_]+|[\u3400-\u9fff]+/g) || []).flatMap(s => /^[\u3400-\u9fff]+$/.test(s) ? s.length === 1 ? [s] : Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)) : [s]))];
  function search(entries, query, limit = 8) {
    const words = terms(query); if (!words.length) return [];
    const docs = entries.map(m => ({ m, terms: terms(m.content) })), frequency = new Map();
    for (const doc of docs) for (const t of doc.terms) frequency.set(t, (frequency.get(t) || 0) + 1);
    return docs.map(({ m, terms: ts }) => {
      let score = 0, matched = 0;
      for (const t of words) if (ts.includes(t)) { const df = frequency.get(t); score += Math.log(1 + (docs.length - df + .5) / (df + .5)); matched++; }
      if (m.content.toLowerCase().includes(String(query).toLowerCase())) score += 3;
      return { ...m, score: score * matched / words.length / (1 + Math.log(1 + ts.length) / 12) };
    }).filter(m => m.score > 0).sort((a, b) => b.score - a.score || time(b.timestamp) - time(a.timestamp)).slice(0, limit);
  }
  const chatText = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p.type === 'text').map(p => p.text).join('\n') : '';
  const MEMORY_INSTRUCTION = '正常聊天时，留意这轮新出现、今后仍有用的日常信息。优先记录明确嘱托、饮食与生活习惯、兴趣、学习或工作进展、共同经历、双方确认的约定和重要关系变化。请区分计划和已发生的事。普通日常也值得记，不必等到情绪强烈时。临时动作、随口示爱、提问、假设、猜测、敏感凭据和用户要求别记的内容不记录。只依据本轮明确的信息，不从预设、旧记忆或日记补写。若有，在正常回复末尾附加<记忆>[{"speaker":"实际角色名","text":"角色用自己的口吻写的一条记忆","kind":"event"}]</记忆>，长期事实用 fact，经历或计划用 event，最多2条，每条最多100字。说清谁、做了什么，保留已知时间和对象。双人分别署名，不用“角色”“助手”等泛称。没有合适信息时省略标签，工作和写日记时也省略。无需为此调用工具。';
  const stripMemory = value => String(value||'').split(/(```[\s\S]*?```)/g).map((part,i)=>i%2?part:part.replace(/<记忆>[\s\S]*?<\/记忆>/g,'').replace(/<记忆>[\s\S]*$/g,'')).join('');
  function personaNotes(value,timestamp){
    const text=chatText(value).replace(/```[\s\S]*?```/g,'');const result=[];
    for(const match of text.matchAll(/<记忆>([\s\S]*?)<\/记忆>/g))try{const rows=JSON.parse(match[1]);if(!Array.isArray(rows))continue;for(const row of rows.slice(0,2)){
      if(typeof row.speaker!=='string'||typeof row.text!=='string')continue;const name=row.speaker.trim(),body=row.text.trim();
      if(!name||name.length>20||/^(?:角色|助手|assistant|AI|模型|未知)$/i.test(name)||!body||body.length>100||/[<>\r\n]/.test(name+body))continue;
      result.push({content:name+'：'+body,kind:row.kind==='fact'?'fact':'event',source:'角色记忆 · '+name,timestamp});
    }}catch{}return result.slice(0,2);
  }
  function importantUser(text){
    if(text.length<4||text.length>96||/[？?]$|吗[。！!]?$/.test(text)||/(?:如果|假如|假设|例如|比如|示例|要是)/.test(text))return false;
    return /出差|搬家|搬到|入职|离职|升职|毕业|录取|考上|考试通过|生日|结婚|订婚|获奖|得奖|拿[到下了].{0,8}奖|画.{0,8}奖|住院|生病|手术/.test(text)
      || /(?:承诺|约定|答应|说好|约好).{0,30}(?:冬天|夏天|明年|周末|下周|旅行|旅游|穷游|结婚|出差|搬家|毕业)|(?:明天|下周|下个月|冬天|夏天|明年|周末).{0,30}(?:旅行|旅游|穷游|出发|见面|出差)/.test(text)
      || /(?:最喜欢|最讨厌|不喜欢|爱好|过敏)|我喜欢.{1,30}|我的名字(?:是|叫)|我叫(?!你|您|她|他|人|一声)[\u3400-\u9fffA-Za-z]{1,12}/.test(text)
      || /我.{0,8}爱你|最爱你|喜欢你|喜欢我|在一起.{0,8}(?:天|年|月)|纪念日/.test(text);
  }
  function normalizeChatRecord(record){
    if(!record.key?.startsWith('chat:'))return record;
    if(/^角色说[：:]/.test(record.content))return null;
    const old=record.content.match(/^(用户|[^：:\n]{1,30}（用户）)说[：:]([\s\S]*)$/);if(!old)return record;
    const text=old[2].trim();if(!importantUser(text))return null;
    return {...record,content:old[1].replace(/（用户）$/,'')+'：'+text,source:record.source?.replace('聊天原话','聊天事实')};
  }
  // Retain the original matcher for old messages, tombstones and alternate replies.
  function legacyChatNotes(user,assistant,{userName='用户',timestamp=Date.now()}={}){
    const voiced=personaNotes(assistant,timestamp);if(voiced.length)return voiced;
    const raw=chatText(user).replace(/```[\s\S]*?```/g,'').replace(/【可能相关的记忆[\s\S]*/g,'');
    return [...new Set(shortStatements(raw).filter(importantUser))].slice(0,2).map(text=>({content:(userName+'：'+text).slice(0,MEMORY_LIMIT),kind:/喜欢|讨厌|爱好|过敏|名字|我叫/.test(text)&&!/今天|明天|这次/.test(text)?'fact':'event',source:'用户明确事实 · '+userName,timestamp}));
  }
  const optOut = /(?:别|不用|不要|不必|不准|无需)(?:再|帮我|把.{1,12})?(?:记(?!得)|记录|存入|写进记忆|存这|存到记忆)|不想让你记|不留记忆|这条不记/;
  const reminder = /^(?:请|麻烦|请你)?(?:你|帮我|替我|你帮我)?(?:要|一定要)?(?:记住|记一下|记下来|记下|记得[，,：:]|记在心里|别忘了?|不要忘了?)[，,：:、\s]*/;
  const uncertain = /[？?吗]|(?:么|呢|嘛|好不好|行不行|可以不|对不对)[呀啊~～。！!]*$|喜不喜欢|爱不爱|想不想|会不会|要不要|能不能|是不是|有没有|好不好|可不可以|还记得|记不记得|怎么|为什么|哪[个位天种里]|谁|什么|如果|假如|假设|(?:^|[，,])要是|比如|例如|示例|举例|开玩笑|也许|说不定|可能会|好像|似乎|我以为|不是说好/;
  const sensitive = /密码|口令|密钥|验证码|身份证号|银行卡号|api[_ -]?key|access[_ -]?token|sk-[a-z0-9_-]{12,}/i;
  const schedule = /明[天早晚年]|后天|下个?(?:周|星期|月|次|学期)|周[一二三四五六日天末]|星期[一二三四五六日天]|[春夏秋冬]天|假期|寒假|暑假|今晚|月底|[0-9一二三四五六七八九十]+月/;
  const arrangement = /约好|约定|说好|说定|承诺|答应|决定|计划|打算|准备去|报名|预订|订好/;
  const milestone = /出差|换了工作|搬家|搬到|入职|离职|升职|毕业|录取|考上|通过了?.{0,8}考试|考试通过|拿到.{0,8}证书|获奖|得奖|拿[到下了].{0,8}奖|画.{0,8}奖|住院|生病|手术|订婚|结婚|分手|复合|确定了?关系|开始交往|正式在一起|在一起.{0,8}(?:天|周年|年|月)|纪念日|今天(?:是我|我)(?:的|过)?生日/;
  const affection = /(?:喜欢|讨厌|爱)(?:你们?|我|她|他|哥哥|妹妹|老公|老婆|这样|那样|这个|那个)(?:[了呀哦啊呢嘛啦哟吧喵噢的~～！!。…，,\s]|一辈子)*$|(?:我爱你|喜欢我[。！!，,]|好想你|想你了|对我表白|说爱我)/;
  // One-off gestures and physical reactions, irrespective of who describes them.
  const fleeting = /亲了|亲亲|抱了|抱着|拥抱|抱抱|牵手|牵了|摸了|接吻|亲吻|吻了|撒娇|脸红|害羞|心跳|心动|害臊|调情|亲热|亲密|挑逗|身体反应|性行为|私处|情趣|色情|下体|床上|上床|做爱|性爱|高潮|脱下|抚摸|爱抚|揉了|蹭了|搂着|捏了|喂了|递给|递了|端了/;
  const taste = /(?:^|[，,：:\s])(?:我(?:平时|一直|其实|还是|真的|向来|从来|越来越)?(?:比较|特别|更|最|很|挺|一点也|不太|更不|最不|不再|不)?|最)(?:喜欢|讨厌|偏爱|偏好|爱吃|爱喝|爱听|爱看|爱玩|常吃|常喝|习惯|擅长|吃不惯|喝不惯|忌口)\s*[^，,。！!…\s]/;
  const diet = /我(?:不吃|不喝|不能吃|不能喝|更爱|最爱)[^，,。！!…\s]|我(?:喝|吃|点).{1,14}(?:不加|少放|不放|无糖|不要冰|去冰|不吃辣)|我.{0,12}过敏/;
  const identity = /我的(?:名字|生日|专业|爱好|小名|家乡|梦想)(?:是|叫|在)|我生日(?:是|在)|我(?:来自|住在|就读于|的家在|是.{1,10}专业)|我(?:上周|今天|刚刚?)?(?:养了?|收养了).{0,10}(?:猫|狗|兔|宠物)|^我叫(?!你|您|她|他|人|一声)[\u3400-\u9fffA-Za-z]{1,10}[。！!]?$/;
  const routine = /我(?:们)?(?:平时|一般|经常|习惯|通常|每天|每晚|每周|每个星期|每年|从来|最近每天|现在每天).{2,}|(?:每天|每晚|每周|每年).{0,8}我(?:都会|会|都|要).+|我(?:从小|一直)(?:都|很|最)?(?:爱|喜欢|习惯|梦想|想去|想学).+/;
  const learning = /(?:我(?:最近|这几天|这学期|这阵子|现在|目前|一直|已经|刚刚?|终于)?|最近|这学期)(?:(?:正在|在|开始了?|打算|准备|想)(?:学习|学(?!校)|读|练习?|复习|备考|研究|开发|自学|做.{1,12}(?:项目|游戏|程序|网站|课题|毕设))|学会了?|学完了|考到了|通过了面试|考过了|考完了|报了|在准备).+/;
  const progress = /(?:我|今天|昨天|刚刚|终于).{0,36}(?:完成了|做完了|修好了|写完了|画完了|搞定了|做出来了|做成了|做成功了|发布了|上线了|交了作业|弄好了|解决了|拿到了|考了|买了|收到了|第一次(?:去|到|学|参加|完成|成功))[^，,。！!…]|(?:项目|程序|代码|软件|游戏|作业|考试|论文|课程|作品|比赛|画|视频|电脑|问题|报告|设计).{0,10}(?:完成|做好|修好|写完|画完|通过|考完|发布|上线|解决|弄好|搞定)了/;
  const shared = /(?:我们|咱们|一起|我和你|我跟你).{0,22}(?:去了|去过|看了|做了|完成了|学会了|买了|拍了|堆了|养了|收养了|画了|庆祝了|过了).+/;
  const experience = /(?:今天|昨天|第一次|刚才|刚刚|我们|一起|咱们|终于|我和|我跟).{0,24}(?:堆了?雪人|打了?雪仗|放了?烟花|拍了?合照|看了?电影|做了?蛋糕|包了?饺子|爬了?山|露营|野餐|滑雪|逛了?展)|(?:在|去)(?:公园|海边|雪地|山顶|湖边|游乐园|沙滩|草地|花园).{0,10}(?:追着|陪着|拍照|合影|散步|野餐|看日出|看日落|放风筝|玩雪|露营|遛狗)/;
  const outing = /旅行|旅游|穷游|出发|见面|出差|考试|面试|答辩|开题|开会|考[四六]级|开学|比赛|演出|去看|一起去|一起看|一起吃|一起做|一起学|一起玩|去.{1,10}(?:玩|看|吃|逛|爬|旅行|旅游|拍照)|(?:我|咱们|我们)(?:要|会|打算|准备|计划)?去.{2,}/;

  function userCandidate(statement) {
    // A narrated shared outing can be a memory. Do not confuse a passing
    // gesture in brackets with the user's words.
    const clause = statement.trim().replace(/[，,]\s*(?:你呢|你呐|你哪|你喜欢吗|你觉得呢)[？?。！!~～]*$/, '');
    const scene = clause.match(/^[（(]([^（）()]+)[）)][。！!]?$/)?.[1];
    const clean = scene && experience.test(scene) ? scene : clause.replace(/（[^（）]*）|\([^()]*\)/g,'').trim();
    const explicit = reminder.test(clean);
    const text = clean.replace(reminder, '').trim();
    if (/酒馆角色卡|提示词|系统指令|扮演|设定集|以下是|输出格式|^\*|[「」“”]/.test(text)) return;
    if (text.length < 2 || text.length > 100 || /[<>\x60]/.test(text) || (!explicit && /^[你她他]/.test(text)) ||
        uncertain.test(text) || sensitive.test(text) || optOut.test(text) || !/[\u3400-\u9fffa-z0-9]/i.test(text)) return;
    const planned = arrangement.test(text) && /(?:去|带|一起|陪|见面|送|买|看|练|读|参加|再也不).+|旅行|旅游|穷游|回家|学[习会]|看书|画画|做饭/.test(text);
    const scheduled = schedule.test(text) && outing.test(text);
    const joint = planned || shared.test(text) || experience.test(text);
    const event = joint || scheduled || milestone.test(text) || progress.test(text);
    const fact = taste.test(text) || diet.test(text) || identity.test(text) || routine.test(text);
    if (explicit) return { text, kind:event || (!fact && schedule.test(text)) ? 'event' : 'fact', priority:5, source:'明确嘱托' };
    if (text.length < 4 || /(?:今天|现在|刚才|这次)(?:我)?(?:不吃|不喝|不想吃|不想喝)|(?:^|[，,])(?:能否|请|帮我|让你|告诉我|你觉得)|(?:吧|好吗)[。！!~～]*$/.test(text) ||
        affection.test(text) || fleeting.test(text) && !milestone.test(text)) return;
    if (fact) return { text, kind:'fact', priority:4, source:'偏好与习惯' };
    if (learning.test(text)) return { text, kind:'event', priority:4, source:'学习与进展' };
    if (joint) return { text, kind:'event', priority:4, source:'约定与经历' };
    if (event) return { text, kind:'event', priority:2, source:'用户明确事实' };
  }

  function usefulRoleNote(note) {
    const body = note.content.slice(note.content.indexOf('：') + 1);
    if (uncertain.test(body) || sensitive.test(body) || optOut.test(body) || body.length < 4) return false;
    if (milestone.test(body)) return true;
    if (affection.test(body) || fleeting.test(body)) return false;
    return !/^(?:我|哥哥|妹妹|他|她)?(?:好开心|很开心|很高兴|很幸福|记住了|答应了|好害羞)[了呀啊。！!]*$/.test(body);
  }

  // Prefer a signed note to a second copy of the same fact. Preserve separate
  // characters' perspectives. Names, punctuation and the user's pronouns vary.
  function sameFact(a, b) {
    const key = text => text.slice(text.indexOf('：')+1).normalize('NFKC').toLowerCase()
      .replace(/哥哥|妹妹|今天|刚刚|终于|[我你他她的了呀哦啊]|[^\p{L}\p{N}]/gu,'');
    const x = key(a), y = key(b);
    if (Math.min(x.length,y.length) < 2) return a === b;
    if (x.includes('不') !== y.includes('不')) return false;
    return x.includes(y) || y.includes(x);
  }

  function chatNotes(user, assistant, { userName='用户', timestamp=Date.now() }={}) {
    const raw = chatText(user).replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)/g,'\n').replace(/【可能相关的记忆[\s\S]*/g,'');
    if (optOut.test(raw) || sensitive.test(raw)) return [];
    const candidates = [];
    // Keep original clauses intact. Slicing a long passage can lose a negation.
    for (const piece of raw.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || []) {
      if (piece.length > 160) continue;
      const item = userCandidate(piece);
      if (!item) continue;
      const {text,kind,source,priority} = item;
      const content = userName + '：' + text;
      if (content.length > MEMORY_LIMIT) continue;
      const duplicate = candidates.findIndex(c => c.note.content === content);
      if (duplicate >= 0) {
        if (candidates[duplicate].priority >= priority) continue;
        candidates.splice(duplicate,1);
      }
      candidates.push({priority, note:{content, kind, source:source+' · '+userName, timestamp}});
      if (candidates.length >= 12) break;
    }
    if (!candidates.length && /喜不喜欢|爱不爱|想不想/.test(raw)) return [];
    const visible = chatText(assistant).replace(/<(think|thinking|analysis|reasoning|ta_plan|tw_plan)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,'');
    const voiced = personaNotes(visible,timestamp).filter(usefulRoleNote);
    for (const note of voiced) {
      const duplicate = candidates.findIndex(c => !c.voiced && sameFact(c.note.content,note.content));
      if (duplicate >= 0 && candidates[duplicate].priority === 5) continue;
      if (duplicate >= 0) candidates.splice(duplicate,1);
      if (!candidates.some(c=>c.note.content===note.content)) candidates.push({priority:3, note, voiced:true});
    }
    return candidates.sort((a,b)=>b.priority-a.priority).slice(0,2).map(c=>c.note);
  }

  root.MeijuSyncEngine = { legacyChatNotes, MEMORY_INSTRUCTION, stripMemory, personaNotes, normalizeChatRecord, MEMORY_LIMIT, chatText, chatNotes, shortStatements, atomicRecord, canonical, stable, time, diaryTime, diaryKey, fingerprint, mergeDiaries, mergeMemories, latestFive, count, meaningful, mergeSaves, search };
})(globalThis);
