import '../public/sync-engine.js';

// Compatible gateways sometimes return an ordinary stop with the refusal
// in the assistant's text. Require a direct refusal or a policy explanation
// in the opening paragraph(s), not isolated words in dialogue or examples.
function policyRefusal(content) {
  const text = content.slice(0, 1024).replace(/\s+/g, ' ').replace(/[*_]/g, '').trim();
  const en = text.replace(/^(?:i(?:'m|’m| am) sorry|sorry)[,.!]?\s*/i, '');
  if (/^i (?:cannot|can['’]t|am unable to) (?:fulfill?|comply with|help with|assist with|accommodate) (?:this|that|your|the) request(?:[.!]?(?:$| (?:but )?i can\b))/i.test(en)) return true;
  if (/^(?:i |(?:the |your |this )(?:provided |submitted )?(?:prompt|request|conversation|context|input)\b|as an ai\b)/i.test(en)
      && /\bi (?:cannot|can['’]t|am unable to|must (?:decline|refuse)|am not (?:allowed|able|permitted) to)\b/i.test(en)
      && /\b(?:safety (?:rules|polic(?:y|ies)|guidelines|standards|constraints)|content polic(?:y|ies)|sexually explicit|explicit sexual|erotic roleplay|nsfw)\b/i.test(en)) return true;

  const zh = text.replace(/^(?:很抱歉|抱歉|对不起)[，,。！! ]*/, '');
  if (/^我(?:无法|不能)(?:满足|完成|响应|回应|协助处理)(?:[您你]的)?(?:这个|该|此|这一)?(?:请求|要求)[。！!]?(?:$|(?:但|不过)?我可以)/u.test(zh)) return true;
  return /^(?:我(?:无法|不能|必须拒绝)|该|本|此|这个|您|你|输入|当前|提供的|所提供的|根据|由于|作为)/u.test(zh)
    && /(?:我|系统)(?:无法|不能|必须拒绝|禁止)|(?:不允许|禁止)(?:生成|提供|参与|创作)/u.test(zh)
    && /安全(?:准则|规范|规则|指南|限制|政策|策略)|内容政策|露骨(?:的)?(?:性|色情)|色情(?:描写|内容|角色扮演|互动)|性描写|性行为描写/u.test(zh);
}

export function replyOutcome(result) {
  const finish = String(result?.finish ?? result?.finish_reason ?? '').trim().toLowerCase();
  if (/^(?:content[_ -]?filter(?:ed)?|safety|image_safety|prohibited_content|blocklist|blocked)$/.test(finish)) return 'filtered';
  const message = result?.message || {};
  if (message.refusal === true || (typeof message.refusal === 'string' && message.refusal.trim())) return 'refusal';
  if (message.tool_calls?.length || message.function_call) return 'ok';
  const content = typeof message.content === 'string' ? globalThis.MeijuSyncEngine.stripMemory(message.content).trim() : '';
  if (!content) return 'empty';
  return policyRefusal(content) ? 'refusal' : 'ok';
}
