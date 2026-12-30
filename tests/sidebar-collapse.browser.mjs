import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { startApp } from '../src/server.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');

test('桌面会话栏折叠释放整列、保持草稿并记住选择，窄屏抽屉独立开合', async t => {
  const root = mkdtempSync(join(tmpdir(), 'meiju-sidebar-'));
  const errors = [];
  const app = await startApp({ root, port: 0, syncPort: 0, callModel: async () => {
    errors.push('切换会话栏不应发送消息');
    throw new Error('unexpected request');
  } });
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const viewport = width => ({ width, height: 800 });
  const page = await browser.newPage({ viewport: viewport(1150) });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const sidebar = page.locator('#workspace-sidebar'), close = page.locator('#sidebar-close');
  const toggle = page.locator('#sidebar-toggle'), input = page.locator('#chat-input');
  const main = page.locator('body > main'), backdrop = page.locator('#sidebar-backdrop');
  const expanded = async () => {
    await close.waitFor();
    const panel = await sidebar.boundingBox(), button = await close.boundingBox();
    assert.ok(button.x >= panel.x && button.x + button.width <= panel.x + panel.width + 0.5);
    assert.ok(button.y >= 0 && button.y + button.height <= page.viewportSize().height);
    assert.ok((await main.boundingBox()).x >= panel.x + panel.width - 0.5);
    assert.equal(await backdrop.isVisible(), false);
  };
  const collapsed = async () => {
    await page.locator('#sidebar-toggle[aria-expanded="false"]').waitFor();
    await sidebar.waitFor({ state: 'hidden' });
    assert.equal(await main.evaluate(el => el.inert), false);
    assert.equal(await backdrop.isVisible(), false);
    assert.equal((await main.boundingBox()).width, page.viewportSize().width);
  };
  await page.goto(app.url);
  await page.locator('#chat-input:enabled').waitFor();
  await expanded();
  await input.fill('这句还没发');
  await close.click();
  await collapsed();
  assert.equal(await toggle.evaluate(el => document.activeElement === el), true);
  assert.equal(await input.inputValue(), '这句还没发');
  await page.reload();
  await page.locator('#chat-input:enabled').waitFor();
  await collapsed();

  await page.setViewportSize(viewport(390));
  await collapsed();
  await toggle.click();
  await backdrop.waitFor();
  assert.equal(await sidebar.isVisible(), true);
  assert.equal(await main.evaluate(el => el.inert), true);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  await collapsed();
  await page.setViewportSize(viewport(601));
  await collapsed();
  await toggle.click();
  await expanded();
  await page.setViewportSize(viewport(390));
  await collapsed();
  await page.setViewportSize(viewport(1150));
  await expanded();
  await page.reload();
  await expanded();
  assert.deepEqual(errors, []);
});
