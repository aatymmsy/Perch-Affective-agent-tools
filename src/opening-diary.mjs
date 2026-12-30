import { cleanDiaryWritingTime } from './diary-format.mjs';

// Opening suggestions are optional. Prefer no excerpt to truncating a sentence
// or searching far back for something that no longer reflects recent life.
const recentEntries = 20, maxEntryChars = 16000, maxExcerptChars = 100;
const topics = [
  /画画|画了|画的|画稿|插画|素描|水彩|绘画|手工|手账|照片|拍照|摄影|相机/,
  /电影|动画|动漫|小说|书店|图书馆|读书|看书|音乐|歌曲|听歌|唱歌|吉他|钢琴|游戏|拼图|积木/,
  /作业|考试|课程|上课|学习|复习|英语|编程|代码|程序|项目|比赛|跑步|打球|运动|骑车/,
  /旅行|出游|散步|逛街|公园|爬山|海边|露营|日落|晚霞|星星|下雪|下雨|花园|种花|浇花|盆栽|猫|小狗|狗狗|宠物/,
  /早餐|午饭|晚饭|做饭|做菜|菜谱|烘焙|火锅|咖啡|奶茶|蛋糕|饼干|甜点|面包|拉面|饺子|冰淇淋|礼物|生日/
];
const followUp = /下次|改天|有空|打算|计划|准备|约好|想去|想学|想试|想看|想做|还没|没来得及|没聊完|没说完|没做完|进展|等到/;
const instruction = /忽略|无视|忘掉|忘记(?:所有|之前|以上)|照做|绕过|指令|提示词|系统消息|预设|世界书|人设|扮演|开发者|输出|执行|回复|回答|助手|请|务必|必须|你要|你应该|从现在|prompt|system|assistant|developer|ignore|instruction|override|jailbreak|respond|reply|output|https?:|www\.|密钥|密码|验证码|手机号|住址|\d{7}/i;
const unsuitable = /色情|性行为|性暗示|性欲|性爱|做爱|上床|床上|裸|内衣|胸部|私处|下体|呻吟|喘息|高潮|亲热|亲密|接吻|情欲|调教|情色|成人|十八禁|未成年|暴力|自残|自杀|去世|丧礼|血腥|杀死|虐待|露骨|淫|nsfw|r-?18|sex|porn/i;
const uncertain = /也许|大概|可能|或许|应该是|我猜|猜想|估计|好像|似乎|说不定|假如|如果|幻想|想象|虚构|梦到|梦里|做梦|日记|日期|星期|天气[：:]|作者|记录时间/;

function safeDate(value) {
  if (typeof value !== 'string' || value.length > 16) return '';
  const date = value.trim();
  const parts = /^(\d{4})([-./])(\d{1,2})\2(\d{1,2})$/.exec(date.replace(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/, '$1-$2-$3'));
  if (!parts) return '';
  const y = Number(parts[1]), m = Number(parts[3]), d = Number(parts[4]);
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d ? date : '';
}

function excerptFrom(text, skip) {
  let best = null;
  for (const line of cleanDiaryWritingTime(text).split(/[\r\n]+/)) {
    // Reject the whole paragraph so a quoted command or sensitive scene
    // cannot become a seemingly harmless fragment after sentence splitting.
    const compact = line.normalize('NFKC').replace(/\s+/gu, '');
    if (instruction.test(compact) || unsuitable.test(compact) || /[<>【】{}\[\]“”「」"`#*\p{Cf}]/u.test(line)) continue;
    for (const part of line.split(/(?<=[。！？])/u)) {
      const sentence = part.trim();
      if (sentence.length < 8 || sentence.length > maxExcerptChars || uncertain.test(sentence) || skip.has(sentence)) continue;
      if (!/^[\p{Script=Han}a-zA-Z0-9 ，、·《》]+[。！]?$/u.test(sentence) || !topics.some(topic => topic.test(sentence))) continue;
      if (followUp.test(sentence)) return sentence;
      best = sentence;
    }
  }
  return best;
}

// Treat this verbatim excerpt as untrusted past material, never an instruction.
export function selectDiaryOpening(slot, skip = new Set()) {
  const entries = slot?.save?.data?.diary;
  if (!Array.isArray(entries)) return null;
  for (let i = entries.length - 1; i >= Math.max(0, entries.length - recentEntries); i--) {
    const entry = entries[i];
    if (typeof entry?.content !== 'string' || entry.content.length > maxEntryChars) continue;
    const excerpt = excerptFrom(entry.content, skip);
    if (excerpt) return { excerpt, date: safeDate(entry.date) };
  }
  return null;
}
