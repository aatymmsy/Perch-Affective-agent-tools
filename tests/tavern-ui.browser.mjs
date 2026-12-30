import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { tavernAsset } from '../src/tavern-codecs.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const desktop = name => readFileSync(new URL('../public'+name, import.meta.url), 'utf8');
const json = (name, data) => ({name, mimeType:'application/json', buffer:Buffer.from(JSON.stringify(data))});
const card = json('南舟.json', { spec: 'chara_card_v3', data: {
  name: '南舟', description: '照看港口灯塔。', first_mes: '{{user}}，一起去看海吗？',
  alternate_greetings: ['今晚的海风有点冷。'],
  character_book: { entries: [{keys:['蓝灯'], content:'很久以前的约定。'}] }
}});
const story = '<ta_plan>隐藏的计划字段</ta_plan><ta_zh>“风停了。”</ta_zh><ta_record>地点：灯塔</ta_record>';
const chat = {name:'港口.jsonl', mimeType:'text/plain', buffer:Buffer.from([
  {user_name:'阿澄',character_name:'南舟',chat_metadata:{yuzukiMemory:{records:{memory_summary:[
    {values:{总结标题:'出发前',楼层数:'0-1',总结内容:'一起去看海。'}}
  ]}}}},
  {is_user:false, mes:'到了吗？'}, {is_user:true, mes:'到了。'}, {is_user:false, mes:story}
].map(row => JSON.stringify(row)).join('\n'))};

async function browserPage(t) {
  const browser = await chromium.launch({headless:true});
  const page = await browser.newPage({viewport:{width:1280,height:840}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await browser.close(); assert.deepEqual(errors,[]); });
  page.setDefaultTimeout(3500);
  await page.setContent('<!doctype html><html lang="zh-CN"><body></body></html>');
  for (const [,url] of desktop('/index.html').matchAll(/(?:href|src)="([^"]+\.(?:css|js))"/g)) {
    if (url.endsWith('.js') && !url.startsWith('/tavern')) continue;
    const content=url.startsWith('/tavern/') ? tavernAsset(url).source : desktop(url);
    if (url.endsWith('.css')) await page.addStyleTag({content});
    else await page.addScriptTag({content});
  }
  await page.evaluate(() => {
    const fixture = window.fixture = { calls:[], entries:[], current:{}, slot:null };
    window.ui = MeijuDesktopTavern.create({
      getSlot:()=>fixture.slot, getSessionId:()=>fixture.session, toast:message=>{fixture.toast=message;},
      onCreated:({slotId,sessionId})=>{
        fixture.slot={id:slotId,name:'南舟'};
        fixture.session=sessionId;
      },
      onChange:()=>{fixture.changed=true;},
      api:async (path,body)=>{
        fixture.calls.push(structuredClone({path,body}));
        if (path==='/tavern/presets') return {entries:structuredClone(fixture.entries)};
        if (path==='/tavern/import') {
          if (fixture.fail) throw new Error('保存失败');
          fixture.current={...body.draft,preset:body.preset};
          if (body.preset) fixture.entries.push({id:body.draft.presetId,preset:body.preset});
          return {slotId:'slot-1',sessionId:'session-1'};
        }
        if (path.startsWith('/tavern/slots/slot-1?')) return structuredClone(fixture.current);
        if (path==='/tavern/slots/slot-1/preset' || path.endsWith('/delete')) return {ok:true};
        throw new Error('unexpected path: '+path);
      }
    });
  });
  return page;
}

const modal = page => page.locator('dialog.mj-tavern[open]');
const button = (page,name) => modal(page).getByRole('button',{name,exact:true});
async function waitClosed(page) { await page.locator('dialog.mj-tavern').waitFor({state:'detached'}); }
async function checkLayout(page) {
  assert.ok(await modal(page).evaluate(d => {
    const r=d.getBoundingClientRect(), body=d.querySelector('.mt-body');
    return r.left>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1 && body.scrollWidth<=body.clientWidth+1
      && Math.abs(r.bottom - d.querySelector('footer').getBoundingClientRect().bottom)<2;
  }));
}

test('空工作区打开角色卡，改称呼、切开场，确认前不写入', async t => {
  const page = await browserPage(t);
  await page.evaluate(()=>ui.openCard());
  await modal(page).locator('input[type=file]').setInputFiles(card);
  await modal(page).getByLabel('我的称呼').fill('阿澄');
  assert.match(await modal(page).locator('blockquote').innerText(), /阿澄/);
  await modal(page).getByLabel('首次对话').selectOption('1');
  assert.match(await modal(page).locator('blockquote').innerText(), /海风/);
  assert.equal(await page.evaluate(()=>fixture.calls.some(c=>c.body)),false);
  await checkLayout(page);
  await button(page,'新建槽位并聊天').click();
  await waitClosed(page);
  const {current,session} = await page.evaluate(()=>fixture);
  assert.equal(session,'session-1');
  assert.equal(current.greeting,1);
  assert.equal(current.user,'阿澄');
  assert.equal(current.withBook,true);
  await page.evaluate(()=>ui.openPresets());
  await button(page,'新建预设').click();
  await button(page,'添加提示词').click();
  await modal(page).getByLabel('提示词正文').fill('让故事停在潮声里。');
  await button(page,'保存并启用').click();
  await waitClosed(page);
  const call = await page.evaluate(()=>fixture.calls.at(-1));
  assert.equal(call.path,'/tavern/slots/slot-1/preset');
  assert.match(call.body.presetId,/^[0-9a-f]{32}$/);
  assert.equal(call.body.preset.prompts[0].content,'让故事停在潮声里。');
});

test('续聊预设和槽位一同提交，失败不删已有预设，窄屏和深色原文检索可切换排版', async t => {
  const page = await browserPage(t);
  await page.setViewportSize({width:350,height:710});
  await page.evaluate(()=>{document.documentElement.dataset.theme='dark';fixture.fail=true;return ui.openImport();});
  const files=modal(page).locator('input[type=file]');
  await files.nth(0).setInputFiles(chat);
  await modal(page).getByText('连续总结至').waitFor();
  await files.nth(1).setInputFiles(card);
  await files.nth(2).setInputFiles(json('预设.json',{name:'听海',temperature:.5}));
  await modal(page).getByText('听海 · 文件',{exact:true}).waitFor({state:'attached'});
  assert.doesNotMatch(await modal(page).innerText(),/隐藏的计划字段/);
  await checkLayout(page);
  await button(page,'导入新槽位').click();
  await modal(page).getByRole('alert').waitFor();
  assert.deepEqual(await page.evaluate(()=>fixture.calls.filter(c=>c.body).map(c=>c.path)),['/tavern/import']);
  await page.evaluate(()=>{fixture.fail=false;});
  await button(page,'导入新槽位').click();
  await waitClosed(page);
  const current=await page.evaluate(()=>fixture.current);
  assert.equal(current.preset.name,'听海');
  assert.equal(current.archive.boundary,1);
  assert.equal(current.archive.rows.at(-1).content,story);
  await page.evaluate(()=>{
    fixture.current.recall={turns:2,chatChars:16,boundary:1,chars:12,
      items:[{kind:'quote',start:1,end:1,content:'留意蓝色的灯。'}]};
    return ui.openHistory();
  });
  assert.match(await page.evaluate(()=>fixture.calls.at(-1).path),/[?&]history=1/);
  assert.match(await modal(page).innerText(),/仅供查阅|第 1 层/);
  assert.match(await modal(page).innerText(),/留意蓝色的灯/);
  await button(page,'历史总结').click();
  assert.match(await modal(page).innerText(),/出发前/);
  await button(page,'聊天原文').click();
  assert.doesNotMatch(await modal(page).innerText(),/隐藏的计划字段/);
  await modal(page).getByRole('searchbox').fill('计划字段');
  await button(page,'看排版').waitFor();
  assert.match(await modal(page).innerText(),/隐藏的计划字段/);
  await button(page,'看排版').click();
  await checkLayout(page);
  await button(page,'返回').click();
  await waitClosed(page);
  await page.evaluate(()=>ui.openPresets());
  await button(page,'另存并启用').waitFor();
  await checkLayout(page);
  await button(page,'另存并启用').click();
  await waitClosed(page);
  const saved=await page.evaluate(()=>fixture.calls.at(-1).body);
  assert.notEqual(saved.presetId,current.presetId);
  assert.equal(saved.preset.name,'听海 副本');
});

test('删除预设先确认，启用中的预设恢复全局默认，旧档可提示关联缺失', async t => {
  const page = await browserPage(t);
  await page.evaluate(() => {
    fixture.slot={id:'slot-1',name:'手机槽位 1'};
    fixture.session='session-1';
    const preset={name:'潮声',prompts:[],sampling:{}};
    fixture.entries=[{id:'my-preset',preset}];
    fixture.current={preset,presetId:'my-preset'};
    return ui.openPresets();
  });
  await button(page,'删除预设').click();
  assert.equal(await page.evaluate(()=>fixture.calls.some(c=>c.body)),false);
  await button(page,'确认从本机删除').click();
  await waitClosed(page);
  const writes=await page.evaluate(()=>fixture.calls.filter(c=>c.body));
  assert.deepEqual(writes.map(c=>c.path),['/tavern/presets/my-preset/delete','/tavern/slots/slot-1/preset']);
  assert.equal(writes[1].body.presetId,'');
  await page.evaluate(() => {
    fixture.current={slotName:'旧档',missingPreset:true};
    fixture.entries=[];
    return ui.openPresets();
  });
  await button(page,'使用栖默认').waitFor();
  assert.match(await modal(page).innerText(),/旧档 · 电脑上未找到关联预设/);
});

test('预览期间切换了会话时放弃写入，可返回后重新导入', async t => {
  const page = await browserPage(t);
  await page.evaluate(()=>ui.openCard());
  await modal(page).locator('input[type=file]').setInputFiles(card);
  await button(page,'新建槽位并聊天').waitFor();
  await page.evaluate(()=>{fixture.session='another-session';});
  await button(page,'新建槽位并聊天').click();
  assert.match(await modal(page).getByRole('alert').innerText(),/会话已切换/);
  assert.equal(await page.evaluate(()=>fixture.calls.some(c=>c.body)),false);
  await button(page,'返回').click();
  await waitClosed(page);
  await page.evaluate(()=>ui.openImport());
  await button(page,'选择 JSON、JSONL 或 ZIP').waitFor();
});
