import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, DIARY_REQUEST } from '../src/agent.mjs';
import { Store } from '../src/store.mjs';
import { createSession } from '../src/prompts.mjs';
import { TOOLS } from '../src/tools.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'meiju-recovery-')), store = new Store(root);
  const slot = store.createSlot('测试'), config = { model: 'fixture', maxTokens: 1234,
    maxContextChars: 80000, historyChars: 12000, permissions: 'workspace' };
  const { id } = createSession(store, slot.id, config, TOOLS);
  const calls = [], answers = [];
  const agent = new Agent(store, () => '', async (profile, key, messages, tools) => {
    calls.push(structuredClone({ profile, messages, tools }));
    const next = answers.shift();
    if (!next) throw new Error('模拟接口失败');
    return { message: { content: next.text || next }, finish: next.finish || 'stop', usage: {} };
  });
  t.after(async () => { await agent.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const session = () => store.get('session', id), view = () => store.chatView(id);
  const run = (text, options) => agent.run(id, text, undefined, options);
  const change = (index, text) => run(text, { variant: {
    action: text == null ? 'regenerate' : 'edit', messageId: view().messages[index].id, expectedRevision: view().revision
  } });
  const restore = index => {
    const { id: messageId, variants } = view().messages[index];
    store.selectChatVariant(id, { messageId, expectedRevision: view().revision,
      versionId: variants.versions.find(v => v.id !== variants.selectedId).id });
  };
  const sent = () => calls.at(-1).messages.filter(m => m.role !== 'system');
  return { id, store, calls, answers, session, view, run, change, restore, sent };
}

test('普通聊天留空只续写当前对话，禁止重复开场、空白工作和空会话续写', async t => {
  const f = setup(t);
  await assert.rejects(f.run('   '), /消息不能为空/);
  assert.equal(f.calls.length, 0);
  f.answers.push('雨刚停。', '可以出去散散步了。', '带把伞吧。', '好。');
  await f.run('外面怎么样？');
  const previous = f.view();
  await assert.rejects(f.run(undefined, { firstSpeak: true }), /已有聊天内容/);
  await assert.rejects(f.run('', { work: true }), /消息不能为空/);
  assert.deepEqual(f.view(), previous);
  await f.run('  \n ');
  assert.deepEqual(f.sent().map(row => row.content), ['外面怎么样？', '雨刚停。', '']);
  const cue = row => row.role === 'system' && row.content.includes('本轮用户提交了空输入');
  assert.equal(f.calls[1].messages.filter(cue).length, 1);
  assert.equal(f.calls[1].tools, undefined);
  await f.run('');
  assert.deepEqual(f.sent().slice(-2).map(row => row.content), ['可以出去散散步了。', '']);
  assert.equal(f.calls[2].messages.filter(cue).length, 1);
  await f.run('走吧');
  assert.ok(!f.calls[3].messages.some(cue));
  assert.ok(f.calls[3].tools.length);
  assert.equal(f.calls.length, 4);
  assert.equal(f.view().messages[2].action, null);
  assert.equal(f.view().messages[3].action, 'regenerate');
});

test('续写失败重试不追加空行，重抽续写保留同一个空输入及续写提示', async t => {
  const f = setup(t);
  f.answers.push('故事开头。');
  await f.run('讲个故事吧');
  await assert.rejects(f.run(''), /模拟接口失败/);
  assert.equal(f.session().status, 'error');
  f.answers.push('接着讲。', '换个版本。');
  await f.run(undefined, { retry: true });
  await f.change(3);
  for (const call of f.calls.slice(1)) {
    assert.equal(call.messages.filter(m => m.role === 'user' && m.content === '').length, 1);
    assert.ok(call.messages.some(m => m.role === 'system' && m.content.includes('空输入')));
    assert.equal(call.tools, undefined);
  }
  assert.deepEqual(f.view().messages.map(row => row.content), ['讲个故事吧', '故事开头。', '', '换个版本。']);
});

test('超长回复压缩后留空续写仍能看到上一段的结尾，原文完整保留', async t => {
  const f = setup(t), long = '故事正文。'.repeat(3000) + '最后一行：她推开了那扇门。';
  f.answers.push(long, '门后是花园。');
  await f.run('请开始讲故事。');
  await f.run('');
  assert.equal(f.sent().at(-2)?.role, 'assistant');
  assert.ok(f.sent().at(-2).content.endsWith('她推开了那扇门。'));
  assert.ok(f.sent().at(-2).content.length < f.session().profile.historyChars);
  assert.equal(f.view().messages[1].content, long);
});

test('失败输入可以编辑，改写失败保留原分支，切回原版可以直接重试', async t => {
  const f = setup(t);
  await assert.rejects(f.run('原来的问题'), /模拟接口失败/);
  const original = f.session();
  assert.equal(original.status, 'error');
  await assert.rejects(f.change(0, '另一个问题'), /模拟接口失败/);
  assert.deepEqual(f.session(), original);
  f.answers.push('编辑版回答');
  await f.change(0, '编辑版问题');
  assert.equal(f.session().status, 'idle');
  assert.deepEqual(f.sent(), [{ role: 'user', content: '编辑版问题' }]);
  f.restore(0);
  assert.equal(f.session().status, 'error');
  assert.equal(f.session().error, original.error);
  f.answers.push('原版回答');
  await f.run(undefined, { retry: true });
  assert.deepEqual(f.view().messages.map(row => row.content), ['原来的问题', '原版回答']);
  assert.equal(f.session().status, 'idle');
});

test('直接发下一句不再发送连续失败的输入，原行仍可编辑，重试不重复用户行', async t => {
  const f = setup(t);
  f.answers.push('这条要保留');
  await f.run('之前的聊天');
  await assert.rejects(f.run('失败输入甲'), /模拟接口失败/);
  await assert.rejects(f.run('失败输入乙'), /模拟接口失败/);
  assert.deepEqual(f.sent().map(row => row.content), ['之前的聊天', '这条要保留', '失败输入乙']);
  await assert.rejects(f.run(undefined, { retry: true }), /模拟接口失败/);
  assert.equal(f.view().messages.length, 4);
  f.answers.push('收到新消息');
  await f.run('换个话题');
  assert.deepEqual(f.sent().map(row => row.content), ['之前的聊天', '这条要保留', '换个话题']);
  assert.ok(f.sent().every(row => !('skipFailedInput' in row)));
  assert.deepEqual(f.view().messages.map(row => row.content), ['之前的聊天', '这条要保留', '失败输入甲', '失败输入乙', '换个话题', '收到新消息']);
  assert.equal(f.view().messages[2].action, 'edit');
  f.answers.push('重新答复');
  await f.change(3, '改写失败输入乙');
  assert.deepEqual(f.sent().map(row => row.content), ['之前的聊天', '这条要保留', '改写失败输入乙']);
});

test('中断后发下一句先补齐本批工具回执，不执行旧操作，已完成的结果不丢', async t => {
  const f = setup(t), { store, id } = f;
  const call = id => ({ id, type: 'function', function: { name: 'files_list', arguments: '{}' } });
  store.append(id, { role: 'user', content: '工作任务' });
  store.append(id, { role: 'assistant', content: null, tool_calls: [call('已完成'), call('中断')] });
  store.append(id, { role: 'tool', tool_call_id: '已完成', content: JSON.stringify({ path: '保留回执' }) });
  store.put('session', { ...f.session(), status: 'interrupted', pendingWork: { id: '原工作' }, pendingQuestion: '旧问题' });
  f.answers.push('普通聊天');
  await f.run('聊些别的吧');
  const messages = f.sent();
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.match(messages[2].content, /保留回执/);
  assert.equal(messages[3].tool_call_id, '中断');
  assert.match(messages[3].content, /工具结果未知/);
  assert.equal(messages[4].content, '聊些别的吧');
  assert.equal(f.calls[0].profile.maxTokens, 1234);
  assert.equal(f.session().pendingWork, undefined);
  assert.equal(f.session().pendingQuestion, undefined);
  assert.equal(f.session().status, 'idle');
});

test('日记输出中断后允许直接聊天，校验失败保留重试，合法新输入撤下未完成日记和续写指令', async t => {
  const f = setup(t);
  f.answers.push('在听。', { text: '未完成的日记草稿', finish: 'length' });
  await f.run('原本对话');
  await assert.rejects(f.run(DIARY_REQUEST, { diary: true }), /模拟接口失败/);
  const pending = f.session(), draft = f.view();
  assert.equal(pending.pendingDiary, true);
  assert.equal(pending.pendingDiaryMessageId, draft.messages[2].id);
  await assert.rejects(f.run('', { images: ['invalid'] }), /图片/);
  assert.deepEqual(f.session(), pending);
  assert.deepEqual(f.view(), draft);
  f.answers.push('接着说。');
  await f.run('先不写了');
  assert.deepEqual(f.sent().map(m => m.content), ['原本对话', '在听。', '先不写了']);
  assert.deepEqual(f.view().messages.map(m => m.content), ['原本对话', '在听。', '先不写了', '接着说。']);
  assert.equal(f.session().pendingDiary, false);
  assert.equal(f.session().pendingDiaryTimestamp, undefined);
  assert.equal(f.session().pendingDiaryMessageId, undefined);
  assert.equal(f.session().closed, false);
  assert.equal(f.store.list('diary').length, 0);
});

test('失败日记前的助手回答可以重抽，切回旧版本仍可按原时间重试日记', async t => {
  const f = setup(t);
  f.answers.push('旧回答');
  await f.run('原问题');
  await assert.rejects(f.run(DIARY_REQUEST, { diary: true }), /模拟接口失败/);
  const original = f.session();
  f.answers.push('重抽回答');
  await f.change(1);
  assert.equal(f.session().status, 'idle');
  assert.equal(f.session().pendingDiary, false);
  assert.deepEqual(f.sent(), [{ role: 'user', content: '原问题' }]);
  f.restore(1);
  assert.equal(f.session().pendingDiaryTimestamp, original.pendingDiaryTimestamp);
  f.answers.push('成功的日记');
  await f.run(undefined, { retry: true });
  assert.equal(f.sent().filter(row => row.content === DIARY_REQUEST).length, 1);
  assert.equal(f.session().closed, true);
  assert.equal(f.store.list('diary')[0].timestamp, original.pendingDiaryTimestamp);
});

test('失败工作切换成新的聊天版本不会重做工作，切回后重试沿用原工作预算和 ID', async t => {
  const f = setup(t);
  await assert.rejects(f.run('原来的工作', { work: true }), /模拟接口失败/);
  const prior = f.session().pendingWork;
  f.answers.push('新的聊天版本');
  await f.change(0, '改成普通聊天。');
  assert.equal(f.session().pendingWork, undefined);
  assert.equal(f.calls.at(-1).tools, undefined);
  assert.equal(f.calls.at(-1).profile.maxTokens, 1234);
  f.restore(0);
  assert.equal(f.session().status, 'error');
  assert.equal(f.session().pendingWork.id, prior.id);
  f.answers.push('已恢复之前的工作');
  await f.run(undefined, { retry: true });
  assert.equal(f.calls.at(-1).profile.maxTokens, prior.profile.maxTokens);
  assert.equal(f.store.list('work_event').at(-1).workId, prior.id);
  assert.deepEqual(f.sent(), [{ role: 'user', content: '原来的工作' }]);
});

test('正在生成和已关闭的会话不允许通过错误恢复入口写入', async t => {
  const f = setup(t);
  for (const patch of [{ status: 'running' }, { status: 'error', closed: true }]) {
    f.store.put('session', { ...f.session(), ...patch });
    await assert.rejects(f.run('新输入'), /正在运行|已经结束/);
    await assert.rejects(f.run(undefined, { retry: true }), /正在运行|已经结束/);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.view().messages.length, 0);
});
