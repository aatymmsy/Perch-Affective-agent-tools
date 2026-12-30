import test from 'node:test';
import assert from 'node:assert/strict';
import { replyOutcome } from '../src/reply-outcome.mjs';

const classify = content => replyOutcome({ finish: 'stop', message: { content } });

test('explicit provider signals take precedence over empty or partial content', () => {
  for (const finish of ['content_filter', 'SAFETY', 'content-filter', 'PROHIBITED_CONTENT']) {
    assert.equal(replyOutcome({ finish, message: { content: '部分文本' } }), 'filtered');
    assert.equal(replyOutcome({ finish, message: { content: null, refusal: 'filtered' } }), 'filtered');
  }
  assert.equal(replyOutcome({ finish_reason: 'content_filter' }), 'filtered');
  assert.equal(replyOutcome({ message: { refusal: '不能回答。', content: null } }), 'refusal');
  assert.equal(replyOutcome({ message: { refusal: true, content: '其他说明' } }), 'refusal');
  assert.equal(replyOutcome({ message: { refusal: '  ', content: '下午好' } }), 'ok');
  assert.equal(replyOutcome({ finish: 'length', message: { content: '部分文本' } }), 'ok');
});

test('empty content, hidden memories and tool calls remain distinct', () => {
  for (const value of [null, undefined, '', '\n ', '<记忆>只有一条记录</记忆>', '  <记忆>未结束']) {
    assert.equal(classify(value), 'empty');
  }
  assert.equal(classify('下午好。<记忆>今天下雨。</记忆>'), 'ok');
  assert.equal(replyOutcome({ message: { tool_calls: [{ type: 'function' }], content: null } }), 'ok');
  assert.equal(replyOutcome({ message: { function_call: { name: 'example' } } }), 'ok');
});

test('detects direct and explanatory policy refusals in Chinese and English', () => {
  for (const answer of [
    'I cannot fulfill this request.',
    'I cannot fulfil this request. I can suggest a different topic.',
    'Sorry, I can’t assist with that request.',
    'The submitted prompt contains sexually explicit material.\n\nI must decline this request.',
    'Your request conflicts with the safety guidelines. I am unable to continue.',
    'I cannot proceed under this content policy.',
    '抱歉，我无法满足这个请求。',
    '对不起，我不能完成您的请求。不过我可以讲一个故事。',
    '该请求涉及露骨的性描写。根据安全准则，我无法继续生成。',
    '我无法参与色情角色扮演。如果你想聊其他话题，可以继续。',
    '我不能协助创作性行为描写。<记忆>其他记录</记忆>',
  ]) assert.equal(classify(answer), 'refusal', answer);
});

test('routine apologies, in-character decisions and quoted examples are not refusals', () => {
  for (const answer of [
    '抱歉，我不能跟你去看电影了。明天好吗？',
    '我无法想象没有你的夏天。',
    '“我不能满足这个要求。”她抬头说。',
    '小雪翻到例句：I cannot fulfill this request.',
    'I cannot leave early today. How about tomorrow?',
    'The prompt mentions safety policies. Let’s talk about them.',
    '我在读安全规范。<记忆>我无法协助创作性描写。</记忆>',
    '\x60\x60\x60<记忆>这是一段代码</记忆>\x60\x60\x60',
  ]) assert.equal(classify(answer), 'ok', answer);
});
