import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/server.mjs';
import { completion, listModels } from '../src/provider.mjs';
import { normalizeBaseURL, inferProvider } from '../src/providers.mjs';

async function endpoint(t, handler) {
  const server = http.createServer(handler); await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}
const modelTurnError = '[,[3,"Requests ending with a model turn are not supported.",[["type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails"]]]]';

test('Gemini 中转忽略空内容时，续写、连续续写及后续消息均只发一次，原始空行不变', async t => {
  const requests = [];
  const baseURL = await endpoint(t, async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push(body);
    const turns = body.messages.filter(row => row.role !== 'system' && row.content?.trim());
    if (turns.at(-1)?.role === 'assistant') {
      res.writeHead(400); res.end(modelTurnError); return;
    }
    res.end(JSON.stringify({choices:[{message:{content:'续写成功'}}]}));
  });
  const profile = {baseURL, model: 'pg-gemini-3.8-flash', maxTokens: 8192};
  const messages = [{role:'system',content:'沿用当前人设。'}, {role:'user',content:'讲个故事。'},
    {role:'assistant',content:'从前有一只小猫。'}, {role:'user',content:''}];
  const send = () => completion(profile, '', messages);
  assert.equal((await send()).message.content, '续写成功');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages.slice(0,-1), messages.slice(0,-1));
  assert.equal(requests[0].messages.at(-1).role, 'user');
  assert.match(requests[0].messages.at(-1).content, /续写/);
  messages.push({role:'assistant',content:'它推开了门。'}, {role:'user',content:''});
  await send();
  assert.equal(requests.length, 2);
  assert.ok(requests[1].messages.every(m => m.content.trim()));
  assert.equal(requests[1].messages.at(-1).role, 'user');
  messages.push({role:'assistant',content:'门外是花园。'}, {role:'user',content:'后来呢？'});
  await send();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].messages.at(-1), messages.at(-1));
  assert.equal(messages.filter(row => row.content === '').length, 2);
});

test('自定义模型名收到 model turn 400 时只兼容一次，无空输入不重发', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    requests.push(JSON.parse(opts.body).messages);
    return new Response(modelTurnError, {status: 400});
  });
  const profile = {baseURL: 'https://fixture.invalid', model: 'custom-alias'};
  const history = [{role:'assistant',content:'上一段。'}, {role:'user',content:''}];
  await assert.rejects(completion(profile, '', history), /HTTP 400/);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].at(-1).content, '');
  assert.match(requests[1].at(-1).content, /续写/);
  await assert.rejects(completion(profile, '', [{role:'user',content:'普通消息'}]), /HTTP 400/);
  assert.equal(requests.length, 3);
});

test('续写后正常发消息，网关拒绝历史空行时仅在请求副本移除，保留工具和新输入', async t => {
  const requests = [];
  const baseURL = await endpoint(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    if (request.messages.some(row => row.content === '')) {
      res.writeHead(400); res.end('messages.content must be non-empty'); return;
    }
    res.end(JSON.stringify({choices: [{ message: {content: '好的。'} }]}));
  });
  const messages = [{role: 'assistant', content: '开场'}, {role: 'user', content: ''},
    {role: 'assistant', content: '后续'}, {role: 'user', content: '继续聊天'}];
  const tools = [{type:'function', function:{name:'history_read'}}];
  const result = await completion({model: 'fixture', baseURL}, '', messages, tools);
  assert.equal(result.message.content, '好的。');
  assert.equal(requests.length, 2);
  assert.equal(messages[1].content, '');
  assert.deepEqual(requests[1].messages, [messages[0], messages[2], messages[3]]);
  assert.deepEqual(requests[1].tools, tools);
});

test('模型发现读取当前接口，携带 Key、去重排序并保留实际 ID', async t => {
  const base = await endpoint(t, (req, res) => {
    assert.equal(req.url, '/custom/v1/models'); assert.equal(req.method, 'GET'); assert.equal(req.headers.authorization, 'Bearer draft-test-key');
    res.end(JSON.stringify({ data: [{ id: 'z-model', name: 'Z 模型' }, { id: 'a-model' }, { id: 'z-model' }, { name: 'invalid' }, { id: '' }] }));
  });
  const result = await listModels(`${base}/custom/v1/`, 'draft-test-key');
  assert.deepEqual(result.models, [{ id: 'a-model', name: 'a-model' }, { id: 'z-model', name: 'Z 模型' }]);
  assert.ok(result.fetchedAt);
});
test('鉴权失败、接口缺失、空列表及非兼容响应都有明确反馈', async t => {
  const base = await endpoint(t, (req, res) => {
    if (req.url === '/unauthorized/models') { res.writeHead(401); res.end('should-not-echo-secrets'); }
    else if (req.url === '/missing/models') { res.writeHead(404); res.end(); }
    else if (req.url === '/empty/models') res.end(JSON.stringify({ data: [] }));
    else if (req.url === '/null/models') res.end('null');
    else res.end('<html>not an API</html>');
  });
  await assert.rejects(listModels(`${base}/unauthorized`), /401.*Key 无效/);
  await assert.rejects(listModels(`${base}/missing`), /404.*手动填写/);
  assert.deepEqual((await listModels(`${base}/empty`)).models, []);
  await assert.rejects(listModels(`${base}/null`), /data 列表/);
  await assert.rejects(listModels(`${base}/html`), /不是有效 JSON/);
});
test('模型列表超时可退出，重定向不转发密钥', async t => {
  let leaked = false;
  const other = await endpoint(t, (req, res) => { leaked = true; res.end('{"data":[]}'); });
  const base = await endpoint(t, (req, res) => {
    if (req.url === '/redirect/models') { res.writeHead(302, { Location: `${other}/models` }); res.end(); }
    else { const timer = setTimeout(() => res.end('{"data":[]}'), 1000); res.on('close', () => clearTimeout(timer)); }
  });
  await assert.rejects(listModels(`${base}/slow`, '', { timeoutMs: 50 }), /超时/);
  await assert.rejects(listModels(`${base}/redirect`, 'test-private-key'), /重定向/);
  assert.equal(leaked, false);
});
test('同步可用未保存 Key，不修改配置；已存 Key 仅复用到同地址', async t => {
  const requests = [];
  const base = await endpoint(t, (req, res) => { requests.push({ url: req.url, auth: req.headers.authorization || '' }); res.end('{"data":[{"id":"live-model"}]}'); });
  const root = mkdtempSync(join(tmpdir(), 'meiju-model-settings-')), app = await startApp({ root, port: 0 });
  t.after(async () => { await app.close(); rmSync(root, { force: true, recursive: true }); });
  const token = (await (await fetch(app.url)).text()).match(/name="agent-token" content="([^"]+)"/)[1];
  const headers = { 'X-Agent-Token': token };
  const post = async (path, body) => { const res = await fetch(`${app.url}/api${path}`, { method: 'POST', headers, body: JSON.stringify(body) }); assert.equal(res.status, 200); return res.json(); };
  const state = async () => (await (await fetch(`${app.url}/api/state`, { headers })).json()).config;
  await post('/config', { baseURL: `${base}/saved/v1`, apiKey: 'stored-test-key', model: 'old-model' });
  const before = readFileSync(join(root, 'config.json'), 'utf8');
  const result = await post('/models', { baseURL: `${base}/draft/v1`, apiKey: 'draft-test-key' });
  assert.equal(result.models[0].id, 'live-model'); assert.equal(requests.at(-1).auth, 'Bearer draft-test-key');
  assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), before);
  await post('/models', { baseURL: `${base}/saved/v1/` }); assert.equal(requests.at(-1).auth, 'Bearer stored-test-key');
  await post('/models', { baseURL: `${base}/other/v1` }); assert.equal(requests.at(-1).auth, '');
  await post('/models', { baseURL: `${base}/saved/v1`, apiKey: '' }); assert.equal(requests.at(-1).auth, '');
  assert.equal((await state()).hasKey, true);
  await post('/config', { baseURL: `${base}/other/v1`, model: 'new-model' }); assert.equal((await state()).hasKey, false);
  assert.ok(!JSON.stringify(await state()).includes('stored-test-key'));
});
test('厂商预设无硬编码模型，基础地址校验排除凭据和查询参数', () => {
  assert.equal(inferProvider('https://api.openai.com/v1/'), 'openai'); assert.equal(inferProvider('https://gateway.example/v1'), 'custom');
  assert.equal(normalizeBaseURL(' https://api.deepseek.com/ '), 'https://api.deepseek.com');
  assert.throws(() => normalizeBaseURL('file:///c:/')); assert.throws(() => normalizeBaseURL('https://user:secret@example.com/v1'));
  assert.throws(() => normalizeBaseURL('https://example.com/v1?api_key=private'));
});
