import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { startApp } from '../src/server.mjs';
import { createSession } from '../src/prompts.mjs';
import { importWorldInfo, updateWorldInfo } from '../src/world-info-library.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');

test('desktop temporary dialogue is isolated, starts fresh, retries and cancels', async t => {
  const prefix = 'meiju-temp-chat-test-';
  const root = mkdtempSync(join(tmpdir(), prefix));
  const seen = [];
  const editGate = Promise.withResolvers();
  let cancelled = false, releaseStarted;
  const started = new Promise(resolve => { releaseStarted = resolve; });
  const app = await startApp({ root, port: 0, syncPort: 0, callModel: async (_profile, _key, messages, tools, signal) => {
    assert.equal(tools, undefined);
    seen.push(structuredClone(messages));
    const last = messages.at(-1).content;
    if (['重试测试', '重新输入测试'].includes(last) && seen.filter(rows => rows.at(-1).content === last).length === 1) {
      if (last === '重新输入测试') await editGate.promise;
      throw new Error('fixture failed');
    }
    if (last === '等待取消') {
      releaseStarted();
      await new Promise(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true }));
    }
    return { message: { content: '临时回复' }, finish: 'stop' };
  } });
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await app.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith(prefix));
    rmSync(root, { recursive: true, force: true });
  });
  const slot = app.store.list('slot')[0];
  app.store.put('slot', { ...slot, persona: '角色名为南枝，住在海边。' });
  const main = createSession(app.store, slot.id, {}, []);
  app.store.put('slot', { ...slot, persona: '角色名为榆安，常去山里。' });
  importWorldInfo(app.store, { name: '原有世界书', content: JSON.stringify({ entries: [
    { key: ['钟楼'], content: '本轮命中世界书', position: 1, characterFilter: { names: ['白鹭'] } },
    { key: ['未提到的词'], content: '未命中世界书' },
    { constant: true, triggers: ['regenerate'], position: 1, content: '再次生成时匹配的条目' },
  ] }) });
  importWorldInfo(app.store, { name: '场景专用世界书', content: JSON.stringify({ entries: [
    { constant: true, position: 1, comment: 'NSFW 测试分类', content: '符合场景时命中世界书' },
  ] }) });
  const disabledBook = importWorldInfo(app.store, { name: '停用的世界书', content: JSON.stringify({ entries: [
    { constant: true, content: '停用条目' },
  ] }) });
  updateWorldInfo(app.store, disabledBook.book.id, { enabled: false });
  const snapshot = JSON.stringify(app.store.list('session'));
  const slotSnapshot = JSON.stringify(app.store.list('slot'));
  const page = await browser.newPage({ viewport: { width: 1150, height: 820 } });
  const openSidebar = async () => {
    await page.waitForFunction(() => document.querySelector('#slot-select').value);
    if (await page.isVisible('#sidebar-toggle')) await page.click('#sidebar-toggle');
  };
  await page.goto(app.url);
  await openSidebar();
  await page.locator('#sessions').getByText(main.title, { exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#prefix-status').textContent.startsWith('当前前缀'));
  const entry = page.getByRole('button', { name: '临时对话', exact: true });
  assert.equal(await entry.textContent(), '');
  await page.locator('#chat-input').fill('主窗口草稿');
  await entry.click();
  const dialog = page.getByRole('dialog', { name: '临时对话' });
  const input = dialog.getByRole('textbox', { name: '临时消息' });
  assert.deepEqual(await dialog.boundingBox(), { x: 0, y: 0, width: 1150, height: 820 });
  assert.deepEqual(await dialog.locator('header button').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))), ['返回']);
  const insert = dialog.getByRole('button', { name: '插入人设', exact: true });
  const insertBox = await insert.boundingBox();
  const mainBox = await dialog.locator('.temporary-chat-main').boundingBox();
  assert.ok(Math.abs(insertBox.y + insertBox.height / 2 - (mainBox.y + mainBox.height / 2)) < 2);
  assert.ok(Math.abs(insertBox.x + insertBox.width / 2 - 575) < 2);
  if (process.env.MEIJU_TEMP_CHAT_PREVIEW) await page.screenshot({ path: process.env.MEIJU_TEMP_CHAT_PREVIEW });
  const send = dialog.getByRole('button', { name: '发送临时消息' });
  await input.fill('窗口消息');
  await send.click();
  await dialog.getByText('临时回复', { exact: true }).waitFor();
  assert.match(seen[0][0].content, /南枝/);
  assert.deepEqual(seen[0].slice(1), [{ role: 'user', content: '窗口消息' }]);

  await input.fill('重试测试');
  await send.click();
  await dialog.getByRole('status').getByText('临时消息未取得模型回复，请检查模型设置后重试').waitFor();
  assert.equal(await input.inputValue(), '重试测试');
  await send.click();
  await page.waitForFunction(() => document.querySelectorAll('#temporary-chat-dialog [data-role="assistant"]').length === 2);
  assert.deepEqual(seen.at(-1).slice(1).map(row => row.content), ['窗口消息', '临时回复', '重试测试']);
  await input.fill('等待取消');
  await send.click();
  await started;
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'temporary-chat');
  for (let attempt = 0; !cancelled && attempt < 20; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(cancelled, true);
  assert.equal(JSON.stringify(app.store.list('session')), snapshot);
  assert.equal(await page.locator('#chat-input').inputValue(), '主窗口草稿');

  await page.setViewportSize({ width: 390, height: 680 });
  await entry.click();
  assert.equal(await dialog.locator('[data-role]').count(), 0);
  assert.equal(await input.inputValue(), '');
  const box = await dialog.boundingBox();
  assert.deepEqual(box, { x: 0, y: 0, width: 390, height: 680 });
  await insert.click();
  const personaInput = dialog.getByLabel('插入人设', { exact: true });
  const choose = dialog.getByRole('button', { name: '选择文件' });
  const selectFile = async (name, mimeType, buffer) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
    await chooser.setFiles({ name, mimeType, buffer });
  };
  await personaInput.fill('选择文件失败时保留这段文字');
  await dialog.locator('input[type="file"]').dispatchEvent('cancel', { bubbles: true });
  assert.equal(await personaInput.isVisible(), true);
  assert.equal(await personaInput.inputValue(), '选择文件失败时保留这段文字');
  await selectFile('损坏卡片.json', 'application/json', Buffer.from('{'));
  await dialog.getByText('JSON 文件格式有误', { exact: true }).waitFor();
  assert.equal(await personaInput.inputValue(), '选择文件失败时保留这段文字');
  const largeCard = Buffer.from(JSON.stringify({ spec: 'chara_card_v2', data: {
    name: '纸鸢', description: '守书人', scenario: '旧图书馆',
    character_book: { entries: [{ content: '世界书不进入临时对话'.repeat(25000) }] },
  } }));
  assert.ok(largeCard.length > 512 * 1024);
  await selectFile('纸鸢.json', 'application/json', largeCard);
  await dialog.getByText('纸鸢.json', { exact: true }).waitFor();
  assert.equal(await personaInput.inputValue(), '姓名：纸鸢\n\n角色描述：守书人\n\n场景：旧图书馆');
  const description = '修钟人，29 岁。设定为虚构互动，她和 {{user}} 是彼此熟悉的成年恋人。';
  const backup = { slotId: 1, data: {
    gameData: { currentOutfit: 'outfit13', characterSystemData: { stats: { affection: 90 } } },
    prompts: {
      'sister-high': { data: { name: '旧角色甲' } },
      'sister-dilei': { data: { name: '白鹭', description, age: 29 } },
    },
    diary: [{ content: '旧日记超过窗口'.repeat(30000) }, { date: '2026-09-03', content: '最近一次在钟楼校准时钟' }],
    settings: { marker: '槽位设置' },
  } };
  const backupFile = Buffer.from(JSON.stringify(backup));
  assert.ok(backupFile.length > 512 * 1024);
  await selectFile('槽位1备份.json', 'application/json', backupFile);
  await dialog.getByText('槽位1备份.json', { exact: true }).waitFor();
  assert.match(await dialog.locator('.temporary-chat-slot-info').textContent(), /整槽备份.*最近 2 篇日记.*已启用世界书/);
  assert.equal(await personaInput.inputValue(), '姓名：白鹭\n\n角色描述：' + description);
  backup.data.gameData.characterSystemData.currentPersonaPackId = 'missing-pack';
  await selectFile('缺少所选卡的备份.json', 'application/json', Buffer.from(JSON.stringify(backup)));
  await dialog.getByText('这份槽位备份没有可用的当前人设卡，请选择单张人设卡', { exact: true }).waitFor();
  assert.equal(await personaInput.inputValue(), '姓名：白鹭\n\n角色描述：' + description);
  if (process.env.MEIJU_FILE_IMPORT_PREVIEW) await page.screenshot({ path: process.env.MEIJU_FILE_IMPORT_PREVIEW });
  await dialog.getByRole('button', { name: '使用此槽位' }).click();
  await input.fill('用新角色聊钟楼');
  await send.click();
  await dialog.getByText('临时回复', { exact: true }).waitFor();
  assert.match(seen.at(-1)[0].content, /白鹭/);
  const backupMessages = seen.at(-1);
  const diary = backupMessages.find(row => row.content.startsWith('【备份日记】'));
  assert.ok(diary.content.length < 6100);
  assert.match(diary.content, /2026-09-03.*\n最近一次在钟楼校准时钟/);
  assert.ok(backupMessages.some(row => row.content.endsWith('本轮命中世界书')));
  assert.doesNotMatch(JSON.stringify(backupMessages), /南枝|榆安|旧角色甲|槽位设置|未命中世界书|停用条目/);
  assert.match(JSON.stringify(backupMessages), /符合场景时命中世界书/);
  await input.fill('开始双方自愿的虚构成人亲密互动');
  await send.click();
  await dialog.locator('[data-role="assistant"]').nth(1).waitFor();
  assert.match(JSON.stringify(seen.at(-1)), /符合场景时命中世界书/);
  const firstReply = dialog.locator('[data-role="assistant"]').first();
  const firstInput = dialog.locator('[data-role="user"]').first();
  await input.fill('编辑与重抽时保留的草稿');
  await firstReply.getByRole('button', { name: '重新输出这条回复' }).click();
  await firstReply.getByText('2 / 2', { exact: true }).waitFor();
  assert.equal(await dialog.locator('[data-role="assistant"]').count(), 1);
  assert.equal(await firstReply.getByRole('button', { name: '下一版' }).isDisabled(), true);
  assert.equal(seen.at(-1).at(-1).content, '用新角色聊钟楼');
  assert.match(JSON.stringify(seen.at(-1)), /再次生成时匹配的条目/);
  await firstReply.getByRole('button', { name: '上一版' }).click();
  await firstReply.getByText('1 / 2', { exact: true }).waitFor();
  assert.equal(await dialog.locator('[data-role="assistant"]').count(), 2);
  await firstReply.getByRole('button', { name: '下一版' }).click();
  assert.equal(await dialog.locator('[data-role="assistant"]').count(), 1);
  const edit = page.getByRole('dialog', { name: '重新编辑', exact: true });
  await firstInput.getByRole('button', { name: '编辑这条输入' }).click();
  const editInput = edit.getByRole('textbox', { name: '修改输入内容' });
  assert.equal(await editInput.inputValue(), '用新角色聊钟楼');
  await editInput.fill('重新输入测试');
  await edit.getByRole('button', { name: '保存并重新生成' }).click();
  const firstText = firstInput.locator('.temporary-chat-message');
  try {
    assert.equal(await edit.isVisible(), false);
    assert.equal(await firstText.innerText(), '重新输入测试');
    assert.equal(await firstInput.getByRole('button', { name: '编辑这条输入' }).isDisabled(), true);
  } finally { editGate.resolve(); }
  await edit.getByText('临时消息未取得模型回复，请检查模型设置后重试').waitFor();
  assert.equal(await firstText.textContent(), '用新角色聊钟楼');
  assert.equal(await editInput.inputValue(), '重新输入测试');
  await edit.getByRole('button', { name: '保存并重新生成' }).click();
  await firstInput.getByText('2 / 2', { exact: true }).waitFor();
  assert.equal(await firstText.innerText(), '重新输入测试');
  assert.equal(await edit.isVisible(), false);
  assert.equal(await input.inputValue(), '编辑与重抽时保留的草稿');
  assert.equal(seen.at(-1).at(-1).content, '重新输入测试');
  await firstInput.getByRole('button', { name: '上一版' }).click();
  assert.equal(await firstText.innerText(), '用新角色聊钟楼');
  await firstReply.getByText('2 / 2', { exact: true }).waitFor();
  await firstReply.getByRole('button', { name: '上一版' }).click();
  await dialog.getByText('开始双方自愿的虚构成人亲密互动', { exact: true }).waitFor();
  await firstInput.getByRole('button', { name: '下一版' }).click();
  assert.equal(await firstText.innerText(), '重新输入测试');
  await input.fill('沿修改后的输入继续');
  await send.click();
  await dialog.locator('[data-role="assistant"]').nth(1).waitFor();
  assert.deepEqual(seen.at(-1).filter(row => row.role === 'user').map(row => row.content), ['重新输入测试', '沿修改后的输入继续']);
  assert.equal(JSON.stringify(app.store.list('slot')), slotSnapshot);
  await dialog.getByRole('button', { name: '返回', exact: true }).click();
  await entry.click();
  await input.fill('再次默认聊天');
  await send.click();
  await dialog.getByText('临时回复', { exact: true }).waitFor();
  assert.match(seen.at(-1)[0].content, /南枝/);
  assert.doesNotMatch(seen.at(-1)[0].content, /白鹭|纸鸢|榆安/);
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /备份日记|本轮命中世界书/);
  assert.equal(JSON.stringify(app.store.list('session')), snapshot);
  const legacy = { ...main, title: '旧会话', promptVersion: 1, system: [
    main.system[0], { role: 'system', content: '本会话人设（固定快照）：\n守灯人芦青\n\n参考日记（历史材料，最近最多6000字）：\n旧日记私密内容' },
  ] };
  app.store.put('session', legacy);
  await page.setViewportSize({ width: 1150, height: 820 });
  await page.reload();
  await openSidebar();
  await page.locator('#sessions').getByText('旧会话', { exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#prefix-status').textContent.startsWith('当前前缀'));
  await entry.click();
  await input.fill('旧会话也沿用人设');
  await send.click();
  await dialog.getByText('临时回复', { exact: true }).waitFor();
  assert.match(seen.at(-1)[0].content, /芦青/);
  assert.doesNotMatch(seen.at(-1)[0].content, /旧日记私密内容/);
});
