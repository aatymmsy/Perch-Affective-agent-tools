import { test, expect } from '@playwright/test';
test('conversation starter preserves drafts, history and responsive layout', async ({page}) => {
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('/');
  await expect(page.locator('#slot-select option')).not.toHaveCount(0);
  await expect(page.locator('#workspace-sidebar')).toBeHidden();
  const newSession=page.locator('#header-new-session');
  await expect(newSession).toBeEnabled();
  await page.locator('#chat-input').fill('这段草稿保留');
  await page.locator('#image-file').setInputFiles('public/icon-256.png');
  await expect(page.locator('#image-preview img')).toHaveCount(1);
  const starter=page.getByRole('button',{name:'即时开场',exact:true});
  const diary=page.getByRole('button',{name:'结合日记开场',exact:true});
  for (const width of [1280,760,620]) {
    await page.setViewportSize({width,height:900});
    await expect(newSession.locator('svg')).toBeVisible();
    const boxes = [];
    for (const button of [starter,diary,page.locator('#send')]) {
      await expect(button).toBeVisible();
      const box=await button.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x+box.width).toBeLessThanOrEqual(width);
      for (const other of boxes) {
        expect(box.x+box.width<=other.x || other.x+other.width<=box.x ||
          box.y+box.height<=other.y || other.y+other.height<=box.y).toBeTruthy();
      }
      boxes.push(box);
    }
    expect(await page.locator('#chat-form').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
  }
  await page.setViewportSize({width:1280,height:900});
  await starter.dblclick();
  await expect(page.locator('#first-speak')).toBeDisabled();
  await expect(page.locator('.message.assistant')).toHaveCount(1);
  await expect(page.locator('#first-speak')).toBeDisabled();
  await expect(page.locator('#chat-input')).toHaveValue('这段草稿保留');
  await expect(page.locator('#image-preview img')).toHaveCount(1);
  await expect(page.locator('.conversation-cue')).toHaveText('即时开场');
  await expect(page.locator('#opening-choices')).toBeHidden();
  const thought=page.locator('.assistant .mj-reading-parenthetical');
  await expect(thought).toHaveText('窗外的雨好像停了。');
  await expect(page.locator('.assistant .message-content')).not.toContainText('*',{useInnerText:true});
  await page.locator('#sidebar-toggle').click();
  await expect(page.locator('#workspace-sidebar')).toBeVisible();
  await page.reload();
  await expect(page.locator('.message.assistant')).toHaveCount(1);
  await expect(page.locator('#workspace-sidebar')).toBeHidden();
  await expect(page.locator('#first-speak')).toBeDisabled();
  await expect(page.locator('#send')).toBeEnabled();
  await page.locator('#chat-input').fill('');
  await page.locator('#send').click();
  await expect(page.locator('.message.assistant')).toHaveCount(2);
  await expect(page.locator('#first-speak')).toBeDisabled();
  await expect(page.locator('#opening-choices')).toBeHidden();
  await newSession.click();
  await expect(page.locator('#opening-choices')).toBeVisible();
  await expect(page.locator('#messages .message')).toHaveCount(0);
  await expect(page.locator('#chat-input')).toBeFocused();
  await expect(page.locator('#workspace-sidebar')).toBeHidden();
  expect(errors).toEqual([]);
});
