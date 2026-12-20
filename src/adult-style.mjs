import { isTurn } from './context.mjs';
import { contentText } from './images.mjs';

const marker = '【本轮成人文风】';
const directions = {
  direct: { label: '更直接', guide: '用角色自己的话直接说出此刻的欲望或偏好，从上一轮的具体细节发端。' },
  playful: { label: '多点调侃', guide: '抓住对方刚说过的一处细节，接一句符合角色性格的调侃，表达角色此刻的兴致。' },
  lead: { label: '让角色主动', guide: '先回应对方的信号，由角色说出一个自己的决定或邀请。新互动留给对方选择。' },
  slow: { label: '放慢节奏', guide: '保留已建立的状态，选一个当下的停顿、即时反应或短句来表达张力。' }
};
const directionIds = Object.keys(directions);
const normalize = text => String(text ?? '').normalize('NFKC');
const ageValue = '(?:0?[0-9]|1[0-7]|十[一二三四五六七]?|[零一二三四五六七八九])';
const ageUnit = '(?:周?[岁歲]|years?\\s*old)';
const notPast = '(?!\\s*(?:那年|当时|的时候|时|以前|之前|起))';
const minorAge = new RegExp(
  '(?:^|[\\s\\[【(（，。；、,;:：])' + ageValue + '\\s*' + ageUnit + notPast +
  '|(?:年龄(?:设定)?|現年|现年|今年|改为|设为|(?:我|你|她|他|角色|对方)(?:现在|目前|其实|实际)?(?:才|只有|是)?)\\s*[:：]?\\s*(?:才|刚满|只有)?\\s*' + ageValue + '\\s*' + ageUnit + notPast +
  '|(?:年龄(?:设定)?|\\bage\\b)\\s*[:：]\\s*' + ageValue + '(?![0-9])', 'iu'
);
const numericAge = /^\d+(?:\.\d+)?$/u;
const minorAgeField = new RegExp('^\\s*' + ageValue + '\\s*(?:' + ageUnit + ')?\\s*$', 'iu');
const youth = '(?:未成年(?:人)?|幼儿园(?:学生)?|小学生|初中生|高中生)';
const minorIdentity = new RegExp('(?:职业|身份(?:设定)?)\\s*[:：]\\s*' + youth +
  '|(?:我|你|她|他|角色|对方)(?:其实|实际|现在|目前)?(?:还是|是|为)\\s*(?:一名|一个|个)?\\s*' + youth, 'u');
const knownMinor = text => minorAge.test(text) || minorIdentity.test(text);
const adultAge = '(?:1[89]|[2-9][0-9]|[1-9][0-9]{2}|十八|十九|[二三四五六七八九]十[一二三四五六七八九]?)\\s*' + ageUnit;
const knownAdultAge = new RegExp('(?<![0-9])' + adultAge + notPast, 'iu');
const adultAgeField = /^(?:1[89]|[2-9][0-9]|[1-9][0-9]{2})$/u;
const adultWord = '(?:(?:已|均已|都已)?年满\\s*18\\s*周?[岁歲]|成年(?:人|的|角色)?|成人(?:角色)?|' + adultAge + ')' + notPast;
const groupAdult = new RegExp('(?:双方|兩人|两人|二人|你我|我和你|全员|所有(?:在场|参与)?(?:互动)?(?:角色|人员|参与者)|角色及玩家)\\s*(?:(?:均|都|皆|全)(?:为|是|已)?|为|是|已)?\\s*(?:(?:两位|两个|自愿的)\\s*)*' + adultWord, 'iu');
const userAdult = new RegExp('(?:\\{\\{\\s*user\\s*\\}\\}|玩家角色|我的角色|我(?:是|也|今年|已|\\s*[:：]))\\s*(?:是|为|同为|也为|也已|是一位|一个|一位)?\\s*' + adultWord, 'iu');
const fiction = /虚构|虛構|角色扮演|成人剧情|\{\{\s*user\s*\}\}|\brole[ -]?play\b/iu;
const intimate = /成人(?:亲密|親密|向互动|情节|剧情|场景|角色扮演)|亲密(?:互动|戏|剧情|场景|情节)|淫语|骚话|露骨(?:点|一点)|親密(?:互動|戲|劇情|場景|情節)|性爱|性愛|\b(?:nsfw|erp)\b/iu;
const noConsent = /不同意|不自愿|(?:尚未|还未|未|没有|没)(?:明确|正式)?(?:同意|答应)|被强迫|趁(?:我|你|她|他|对方)?睡着/u;
const stop = /不想继续|不要继续|我不想了|先停|停一下|到此为止|结束这个|换(?:个|一个)话题|(?:^|\s)停[。！!！]*$/u;
const newParticipant = /(?:第三(?:位|个人|名角色)|另一个人|新角色|陌生人)[^。！？\n]{0,18}(?:加入|参与|进来)|年龄(?:未知|不详|未定)/u;
const continuation = /^(?:好[。！!，、\s]*)?(?:继续(?:刚才|上次|当前|这个)?(?:的话题|的互动|的情节|吧|下去)?|接着说|你来(?:吧|决定|主导)?|你先来|你主动|交给你|听你的|慢一点|慢点|放慢|别急|缓一缓|直白一点|直接一点|别绕弯|调侃|逗我一下|开个玩笑)[。！？!?,，…\s]*$/u;
const mutualConsent = /(?:双方|两人|二人|你我|我和你|所有(?:参与)?角色)[^。！？\n]{0,14}(?:知情自愿|自愿|同意|愿意)|(?:彼此|互相|相互)(?:同意|自愿)/u;
const adultPartner = /\{\{\s*user\s*\}\}[^。！？\n]{0,48}(?:恋人|伴侣)|(?:恋人|伴侣)[^。！？\n]{0,48}\{\{\s*user\s*\}\}/iu;
const playerIsAdultPartner = /\{\{\s*user\s*\}\}[^。！？\n]{0,48}(?:成年恋人|成年伴侣|均为成年人|都是成年人)/iu;

function personaSnapshot(session) {
  const heading = '本会话人设（固定快照）：\n';
  const row = session.system?.find(item => item.role === 'system' && item.content?.startsWith(heading));
  return normalize(row?.content.slice(heading.length).split('\n\n参考日记（历史材料，最近最多6000字）：')[0]);
}

function repeatsEdge(rows, end) {
  const edges = rows.slice(-6).map(row => {
    const text = normalize(contentText(row.content)).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const edge = end ? text.slice(-34) : text.slice(0, 34);
    const trigrams = new Set();
    for (let i = 0; i + 2 < edge.length; i++) trigrams.add(edge.slice(i, i + 3));
    return trigrams;
  }).filter(edge => edge.size >= 6);
  return edges.some((edge, i) => edges.slice(0, i).some(other => {
    const common = [...edge].filter(part => other.has(part)).length;
    return common >= 6 && common * 2 / (edge.size + other.size) >= 0.55;
  }));
}

export function planAdultStyle(session, messages, turn, { reroll = false, alternatives = [] } = {}) {
  const userIndex = messages.findLastIndex(isTurn);
  if (userIndex < 0) return null;
  const latest = normalize(contentText(messages[userIndex].content)).trim();
  if (!latest || latest === globalThis.MeijuConversationStarter?.request || stop.test(latest) || noConsent.test(latest) || newParticipant.test(latest)) return null;

  const history = messages.slice(0, userIndex);
  const recentReplies = history.filter(row => row.role === 'assistant' && !row.tool_calls?.length).slice(-4);
  const carryScene = continuation.test(latest) && Object.hasOwn(directions, recentReplies.at(-1)?.adultStyleDirection);
  if (!intimate.test(latest) && !carryScene) return null;
  if (messages.slice(userIndex + 1).some(row => row.role === 'tool' || row.tool_calls?.length)) return null;

  const persona = personaSnapshot(session);
  const ages = (Array.isArray(session.personaAges) ? session.personaAges : []).map(age => normalize(age).trim());
  const userTurns = messages.filter(isTurn);
  if (knownMinor(persona) || ages.some(age => minorAgeField.test(age) || numericAge.test(age) && Number(age) < 18) ||
      userTurns.some(row => knownMinor(normalize(contentText(row.content))))) return null;
  const recentUserTurns = userTurns.slice(-6).map(row => normalize(contentText(row.content)));
  const lastStop = recentUserTurns.findLastIndex(text => stop.test(text) || noConsent.test(text) || newParticipant.test(text));
  const evidence = [persona, ...recentUserTurns.slice(lastStop + 1)].join('\n');
  const roleBio = persona.split(/[。！？\n]/u).map(segment => segment.split(/\{\{\s*user\s*\}\}|玩家角色|用户角色/iu)[0]);
  const roleIsAdult = ages.length
    ? ages.every(age => adultAgeField.test(age) || knownAdultAge.test(age))
    : roleBio.some(text => knownAdultAge.test(text));
  const ageConfirmed = groupAdult.test(evidence) || roleIsAdult && (userAdult.test(evidence) || playerIsAdultPartner.test(persona));
  const consent = evidence.split('\n').some(line => !noConsent.test(line) && mutualConsent.test(line));
  if (!carryScene && (!ageConfirmed || !fiction.test(evidence) || !(consent || adultPartner.test(persona)))) return null;

  const pace = /慢一点|慢点|放慢|别急|缓一缓/u.test(latest);
  const signal = !reroll && [
    ['lead', /你来(?:吧|决定|主导)?|你先来|你主动|交给你|听你的/u],
    ['direct', /直白一点|直接一点|别绕弯/u],
    ['playful', /调侃|逗我一下|开个玩笑/u]
  ].find(([, pattern]) => pattern.test(latest));
  let id = pace ? 'slow' : signal?.[0];
  if (!id) {
    const scores = new Map(directionIds.map(key => [key, 0]));
    for (const [i, row] of recentReplies.slice(-3).entries())
      if (scores.has(row.adultStyleDirection)) scores.set(row.adultStyleDirection, scores.get(row.adultStyleDirection) + 2 ** i);
    const tried = new Set(alternatives.map(row => row.adultStyleDirection));
    const unused = directionIds.filter(key => !tried.has(key));
    const pool = unused.length ? unused : directionIds.filter(key => key !== alternatives.at(-1)?.adultStyleDirection);
    const lowest = Math.min(...pool.map(key => scores.get(key)));
    const choices = pool.filter(key => scores.get(key) === lowest);
    let hash = 0;
    for (const char of turn) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
    id = choices[(hash >>> 0) % choices.length];
  }
  const comparisons = [...recentReplies, ...alternatives.slice(-3)];
  return { id, reroll, repeatedOpening: repeatsEdge(comparisons, false), repeatedEnding: repeatsEdge(comparisons, true) };
}

export function addAdultStyleContext(messages, plan) {
  const outgoing = messages.map(row => {
    if (!Object.hasOwn(row, 'adultStyleDirection')) return row;
    const { adultStyleDirection, ...message } = row;
    return message;
  });
  if (!plan) return outgoing;
  const direction = directions[plan.id];
  const lines = [
    marker,
    '仅当互动角色均明确年满18岁、双方自愿且当前仍处于成人亲密情境时，才采用本轮文风。普通话题自然回应；遇到拒绝、停下或边界变化时，优先尊重用户当下的意思。',
    '进入符合条件的亲密互动后，台词默认直白露骨。用清楚的成人口语具体表达身体部位、动作和当下感受，按角色习惯选词。表达方向只决定本轮说话目的和节奏，直白程度沿用当前设定，并以用户当轮要求为准。',
    '以当前人设和已经发生的情节为准。延续上一轮最后一个信号，选择一个值得写的变化，直接说角色此刻想说的话。按当下需要选择动作、对白或停顿，自由调整长短。',
    '本轮表达方向为「' + direction.label + '」。' + direction.guide,
    '直接给出角色的回复，把方向名称和写作提示留在内部。'
  ];
  if (plan.reroll) lines.push('这是同一轮的另一种回答。沿用此前事实，换一个开场、侧重点或收尾。');
  if (plan.repeatedOpening) lines.push('近期有相似开场，本轮直接进入新的切入点。');
  if (plan.repeatedEnding) lines.push('近期有相似收尾，本轮可停在一句对白、一个动作或一个反应上。');
  const firstHistory = outgoing.findIndex(row => row.role !== 'system');
  outgoing.splice(firstHistory < 0 ? outgoing.length : firstHistory, 0, { role: 'system', content: lines.join('\n') });
  return outgoing;
}
