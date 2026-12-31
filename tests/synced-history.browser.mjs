import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tavernAsset } from '../src/tavern-codecs.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.MEIJU_PLAYWRIGHT_MODULE || 'playwright');
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZfGkAAAAASUVORK5CYII=';
const records = [
  {id:'mobile_1',time:300,count:4,character:'南舟',title:'带相机了吗？',excerpt:'<ta_plan>隐藏计划</ta_plan><ta_zh>带了。</ta_zh>',diarySaved:true,messages:[
    {role:'user',text:'<b>带相机了吗？</b>',image},
    {role:'assistant',text:'（笑）带了。'},
    {role:'assistant',text:'<think>隐藏思考</think><ta_plan>不展示</ta_plan><ta_zh>拍一张吧。</ta_zh><ta_record>地点：码头</ta_record>'},
    {role:'user',text:'一起来吧！',image:'https://bad.invalid/file.png'}
  ]},
  {id:'mobile_2',time:150,count:1,title:'回家',diarySaved:false,messages:[{role:'assistant',text:'走吧'}]},
  {id:'mobile_3',time:350,count:1,title:'回海边',character:'南舟',open:true,revision:'r3',diarySaved:false,messages:[{role:'assistant',text:'去海边散步吗？'}]}
];
let browser;
test.before(async()=>{browser=await chromium.launch({headless:true});});
test.after(async()=>{await browser?.close();});
async function fixture(t,width=1200) {
  const page=await browser.newPage({viewport:{width,height:786}});
  page.setDefaultTimeout(4500);
  const calls=[],errors=[],external=[];
  const state = {
    sessions:[{id:'aa',slotId:'s1',status:'idle',title:'当前对话',createdAt:1}], fail:false, empty:false
  };
  page.on('pageerror',error=>errors.push(error.message));
  t.after(async()=>{await page.close();assert.deepEqual(errors,[]);assert.deepEqual(external,[]);});
  await page.route('**/*',route=>{
    const url=new URL(route.request().url()), path=url.pathname;
    if(url.host!=='demo.test'){external.push(url.host);return route.abort();}
    if(!path.startsWith('/api/')){
      const shared=tavernAsset(path);
      if (shared) return route.fulfill({body:shared.source,contentType:shared.type+';charset=utf-8'});
      if(!/^\/[\w.-]*$/.test(path))return route.fulfill({status:404});
      const file=path==='/'?'/index.html':path;
      try {return route.fulfill({body:readFileSync(new URL('../public'+file,import.meta.url)),contentType:(file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html')+';charset=utf-8'});}
      catch{return route.fulfill({status:404});}
    }
    const method=route.request().method();
    calls.push(method+' '+path);
    const send=(json,status=200)=>route.fulfill({json,status});
    if(path==='/api/state' && url.searchParams.get('afterSync')===state.stamp)return send(null);
    if(path==='/api/state')return send({
      phoneHistory:state.phoneHistory, syncStamp:state.stamp,
      sessions:state.sessions,slots:[{id:'s1',name:'南舟',diaryCount:1,hasArchive:true,summaryCount:1,rowCount:3}],
      config:{permissions:'ask'},sync:{enabled:!!state.stamp,devices:state.stamp?[{name:'测试手机'}]:[],addresses:[],conflicts:[],lastResult:{timestamp:100,result:{chatHistory:{toPC:2,toPhone:3}}}}
    });
    if(path.startsWith('/api/sessions/')){
      const selected=state.sessions.find(s=>path==='/api/sessions/'+s.id);
      if(!selected)return send({error:'会话不存在'},404);
      return send({...selected,messages:[{role:'assistant',content:selected.id==='aa'?'你好':'去海边散步吗？'}],
        profile:{model:'测试'},prefixHash:'fixture',chatRevision:'1',artifacts:[],approvals:[],usage:{requests:0,measured:0}});
    }
    if(path==='/api/slots/s1/diaries')return send([{content:'过去的一天'}]);
    if(path==='/api/slots/s1/memories')return send([]);
    const base='/api/slots/s1/chat-history';
    if(path===base)return send(state.empty?[]:records.map(({messages,...meta})=>meta));
    if(path===base+'/mobile_3/resume'&&method==='POST'){
      if(route.request().postDataJSON().revision!=='r3')return send({error:'版本不匹配'},409);
      if(state.fail)return send({error:'这段聊天仍在生成'},409);
      state.sessions.push({id:'bb',slotId:'s1',originId:'mobile_3',status:'idle',title:'海边',createdAt:2});
      return send({id:'bb'});
    }
    return send(records.find(r=>path===base+'/'+r.id)??{error:'不存在'});
  });
  await page.goto('http://demo.test/');
  await page.locator('#messages .message').waitFor();
  const open=async()=>{
    await page.click('#diary-list');
    await page.locator('#tavern-history').waitFor();
    await page.click('#synced-history');
  };
  return {page,calls,open,state};
}

test('手机主动同步时左栏直接出现同槽会话，筛选、预览和继续不丢草稿',async t=>{
  const {page,calls,state}=await fixture(t);
  await page.fill('#chat-input','留在电脑上的草稿');
  state.stamp='0-0';
  await page.click('#sidebar-toggle');
  await page.click('#sync-button');
  await page.locator('#sync-dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#sync-dialog').waitFor({state:'hidden'});
  assert.equal(await page.isVisible('#phone-filter'),false);
  state.phoneHistory=records.map(({messages,...meta},i)=>({...meta,slotId:i===1?'s2':'s1'}));
  state.stamp='1-400';
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  const phone=page.locator('#sessions .phone-session');
  await phone.first().waitFor();
  assert.equal(await phone.count(),2);
  assert.equal(await page.innerText('#phone-filter'),'手机 2');
  assert.equal(await page.innerText('#session-count'),'3');
  assert.match(await phone.first().innerText(),/可继续/);
  assert.doesNotMatch(await page.innerText('#sessions'),/回家/);
  assert.ok(!calls.some(x=>x.includes('chat-history')));
  await page.click('#phone-filter');
  assert.equal(await page.locator('#sessions .session-row').count(),2);
  await phone.last().locator('button').click();
  await page.locator('#synced-history-reader .synced-history-end').waitFor();
  assert.equal(await page.isVisible('#synced-history-resume'),false);
  await page.keyboard.press('Escape');
  await page.locator('#synced-history-dialog').waitFor({state:'hidden'});
  assert.equal(await page.inputValue('#chat-input'),'留在电脑上的草稿');
  await phone.first().locator('button').click();
  await page.locator('#synced-history-reader').getByText('去海边散步吗？').waitFor();
  await page.click('#synced-history-resume');
  await page.locator('#messages').getByText('去海边散步吗？').waitFor();
  assert.equal(await page.getAttribute('#phone-filter','aria-pressed'),'false');
  await page.locator('#sessions').getByText('当前对话').click();
  await page.waitForFunction(()=>document.querySelector('#chat-input').value==='留在电脑上的草稿');
  assert.deepEqual(calls.filter(x=>x.startsWith('POST')),['POST /api/slots/s1/chat-history/mobile_3/resume']);
});

test('桌面日记里按需查阅聊天历史，原文安全排版、仅日记有 end，返回保留草稿',async t=>{
  const {page,calls,open}=await fixture(t);
  await page.fill('#chat-input','还没发');
  const main=await page.locator('#messages').textContent();
  assert.ok(!calls.some(x=>x.includes('chat-history')));
  await open();
  const list=page.locator('#synced-history-list');
  await list.locator('.synced-history-row').first().waitFor();
  assert.equal(calls.filter(x=>x.includes('chat-history')).length,1);
  assert.match(await list.locator('button').first().textContent(),/可继续/);
  assert.doesNotMatch(await list.textContent(),/隐藏计划/);
  assert.equal(await list.locator('.synced-history-end').count(),1);
  await list.getByText('带相机了吗？',{exact:true}).click();
  const reader=page.locator('#synced-history-reader');
  await reader.locator('.synced-history-end').waitFor();
  assert.equal(await reader.locator('> :last-child').textContent(),'end');
  assert.equal(await reader.locator('.message').count(),4);
  assert.equal(await reader.locator('img').count(),1);
  assert.equal(await reader.locator('b,[data-message-action]').count(),0);
  assert.match(await reader.textContent(),/<b>带相机了吗/);
  assert.doesNotMatch(await reader.textContent(),/不展示|隐藏思考/);
  assert.equal(await reader.locator('.mj-reading-parenthetical').count(),1);
  await reader.getByRole('button',{name:'本轮记录'}).click();
  assert.match(await reader.innerText(),/码头/);
  assert.equal(await page.isVisible('#synced-history-resume'),false);
  await page.keyboard.press('Escape');
  await list.getByText('回家',{exact:true}).click();
  await reader.getByText('走吧').waitFor();
  assert.equal(await reader.locator('.synced-history-end').count(),0);
  await page.click('#synced-history-back');
  await page.keyboard.press('Escape');
  await page.locator('#synced-history-dialog').waitFor({state:'hidden'});
  await page.keyboard.press('Escape');
  assert.equal(await page.inputValue('#chat-input'),'还没发');
  assert.equal(await page.locator('#messages').textContent(),main);
  await page.click('#memory-list');
  await page.locator('#content-dialog').waitFor();
  assert.equal(await page.isVisible('#synced-history'),false);
  assert.equal(await page.isVisible('#memory-hint'),true);
  assert.ok(!calls.some(x=>x.startsWith('POST')));
});

test('继续聊天前可只读预览，重试后保留旧会话草稿与图片、同步计数准确',async t=>{
  const {page,state,calls,open}=await fixture(t);
  await page.fill('#chat-input','原本的文字');
  const source=await page.evaluate(()=>document.createElement('canvas').toDataURL('image/png'));
  await page.locator('#image-file').setInputFiles({name:'draft.png',mimeType:'image/png',buffer:Buffer.from(source.split(',')[1],'base64')});
  await page.locator('#image-preview img').waitFor();
  await open();
  await page.locator('#synced-history-list').getByText('回海边').click();
  await page.locator('#synced-history-reader').getByText('去海边散步吗？').waitFor();
  assert.equal(await page.inputValue('#chat-input'),'原本的文字');
  assert.ok(!calls.some(x=>x.startsWith('POST')));
  state.fail=true;
  await page.click('#synced-history-resume');
  await page.locator('#synced-history-status').filter({hasText:'这段聊天仍在生成'}).waitFor();
  state.fail=false;
  await page.click('#synced-history-resume');
  await page.locator('#messages').getByText('去海边散步吗？').waitFor();
  await page.locator('#content-dialog').waitFor({state:'hidden'});
  assert.equal(await page.inputValue('#chat-input'),'');
  assert.equal(await page.locator('#image-preview img').count(),0);
  await page.fill('#chat-input','后来的草稿');
  await page.click('#sidebar-toggle');
  await page.locator('.session-open').filter({hasText:'当前对话'}).click();
  await page.waitForFunction(()=>document.querySelector('#chat-input').value==='原本的文字');
  assert.equal(await page.locator('#image-preview img').count(),1);
  await page.locator('.session-open').filter({hasText:'海边'}).click();
  await page.waitForFunction(()=>document.querySelector('#chat-input').value==='后来的草稿');
  assert.equal(await page.locator('#image-preview img').count(),0);
  assert.deepEqual(calls.filter(x=>x.startsWith('POST')),Array(2).fill('POST /api/slots/s1/chat-history/mobile_3/resume'));
  await page.click('#sync-button');
  await page.locator('#sync-dialog').waitFor();
  assert.match(await page.locator('#sync-status').innerText(),/到电脑 2 段 · 到手机 3 段/);
});
test('空列表在窄屏深色正常显示，不读取正文',async t=>{
  const {page,state,open,calls}=await fixture(t,360);
  state.empty=true;
  await page.evaluate(()=>document.documentElement.dataset.theme='dark');
  await open();
  await page.locator('#synced-history-list').getByText(/还没有聊天记录/).waitFor();
  const fits=await page.locator('#synced-history-dialog').evaluate(el=>el.scrollWidth<=el.clientWidth);
  assert.equal(fits,true);
  assert.equal(calls.filter(x=>x.includes('chat-history')).length,1);
});
