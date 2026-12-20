export function validDiaryTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
}

export function diaryWritingTime(timestamp) {
  if (!validDiaryTimestamp(timestamp)) throw new Error('日记书写时间无效，未写入');
  const date = new Date(timestamp);
  return `【日记书写时间为${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日${date.getHours()}点】`;
}

export function cleanDiaryWritingTime(content) {
  if (typeof content !== 'string') throw new Error('日记为空，未写入');
  // Replace model-authored metadata, not timestamps quoted within the prose.
  // A repeated footer may also be attached directly to the last sentence.
  return content.replace(/^[\t ]*【日记书写时间为[^】\r\n]{0,120}】[\t ]*(?:\r?\n|$)/gm, '')
    .replace(/(?:\s*【日记书写时间为[^】\r\n]{0,120}】)+\s*$/, '');
}

export function stampDiary(content, timestamp) {
  const body = cleanDiaryWritingTime(content).trim();
  if (!body) throw new Error('日记没有正文，未写入');
  return body + '\n\n' + diaryWritingTime(timestamp);
}
