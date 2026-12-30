import http from 'node:http';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { readFileSync, createReadStream, statSync } from 'node:fs';
import { hash, id, hasSaveFile, phoneSlotNumber } from './store.mjs';
import {isSpace, exchangeSpace, registerSpace, profileForPhone, updatePhoneOverride} from './chat-spaces.mjs';
import { reconcile } from './auto-sync.mjs';
import { exchangeDiarySummary } from './diary-summary.mjs';
import { startDiscovery, DISCOVERY_PORT } from './lan-discovery.mjs';
import { syncChatSetting } from './chat-settings-sync.mjs';
import { worldInfoSnapshot, updateWorldInfo } from './world-info-library.mjs';
import { tavernCardKey } from './persona.mjs';
import { historyIndex, getHistory, mergeHistory } from './chat-history.mjs';

// Preserve legacy pairing and game reconciliation. Independent chats have
// their own directory for clients that support them.
const desktopOnly = (store, slot) => store.isDesktopPlaceholder(slot) ||
  (!!slot?.save?.data?.prompts?.[tavernCardKey]?.data && phoneSlotNumber(slot) == null);

export async function readJSON(req, limit = 24 * 1024 * 1024) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > limit) { const e = new Error('请求过大'); e.status = 413; throw e; } chunks.push(chunk); }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw new Error('JSON 格式无效'); }
}
export const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(body)); };
const equalHash = (a, b) => { const aa = Buffer.from(a || ''), bb = Buffer.from(b || ''); return aa.length === bb.length && timingSafeEqual(aa, bb); };
export class SyncService {
  constructor(store, { voice = null, discoveryPort = DISCOVERY_PORT } = {}) { this.store = store; this.voice = voice; this.discoveryPort = discoveryPort; this.server = null; this.pin = null; this.attempts = 0; this.request = null; this.completed = new Set(); this.lastResult = null; }
  requestSync() { this.request = { id: id(), timestamp: Date.now() }; this.completed.clear(); return this.info(); }
  info() {
    const addresses = Object.values(networkInterfaces()).flat().filter(x => x.family === 'IPv4' && !x.internal && !x.address.startsWith('169.254.')).map(x => `http://${x.address}:${this.port || 39782}`);
    return { enabled: Boolean(this.server?.listening), port: this.port || 39782, addresses, discovery: { enabled: Boolean(this.discovery), port: this.discovery?.address().port || this.discoveryPort, error: this.discoveryError || null }, pairingCode: this.pin && this.pin.expires > Date.now() ? this.pin.code : null, expires: this.pin?.expires, request: this.request, lastResult: this.lastResult, devices: this.store.list('device').map(d => ({ id: d.id, name: d.name, createdAt: d.createdAt })), receipts: this.store.list('sync_receipt'), conflicts: this.store.list('conflict').map(c => ({ id: c.id, slotId: c.slotId, timestamp: c.timestamp })) };
  }
  renewPin() { this.pin = { code: String(randomInt(100000, 1000000)), expires: Date.now() + 300000 }; this.attempts = 0; return this.info(); }
  async start(port = 39782) {
    if (this.server?.listening) return this.info();
    this.port = port;
    const server = http.createServer((req, res) => this.handle(req, res));
    server.requestTimeout = 30000; server.headersTimeout = 10000;
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '0.0.0.0', resolve); });
    this.server = server; this.port = server.address().port;
    this.serverId = this.store.get('preference', 'lan-server-id')?.value;
    if (!this.serverId) { this.serverId = id(); this.store.put('preference', { id: 'lan-server-id', value: this.serverId }); }
    this.discoveryError = null;
    if (this.port === 39782 || this.discoveryPort === 0) {
      try { this.discovery = await startDiscovery({ port: this.discoveryPort, servicePort: this.port, serverId: this.serverId, store: this.store }); }
      catch (error) { this.discoveryError = error.message; console.error('局域网发现不可用，仍可手动连接：', error.message); }
    }
    this.renewPin(); return this.info();
  }
  async stop() { const s = this.server, discovery = this.discovery; this.server = null; this.discovery = null; this.pin = null; if (discovery) await new Promise(resolve => discovery.close(resolve)); if (s) await new Promise(resolve => s.close(resolve)); }
  revoke(deviceId) { this.store.db.prepare('DELETE FROM docs WHERE kind=? AND id=?').run('device', deviceId); }
  async handle(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    try {
      const url = new URL(req.url, 'http://sync.local');
      const path = url.pathname;
      const asset = { '/': ['phone.html', 'text/html'], '/phone.js': ['phone.js', 'text/javascript'], '/phone.css': ['phone.css', 'text/css'] }[path];
      if (req.method === 'GET' && asset) {
        const [file, type] = asset;
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", 'X-Content-Type-Options': 'nosniff' });
        res.end(readFileSync(new URL(`../public/${file}`, import.meta.url))); return;
      }
      if (req.method === 'POST' && path === '/v1/pair') {
        const body = await readJSON(req, 4096);
        if (!this.pin || this.pin.expires < Date.now() || ++this.attempts > 10 || !equalHash(String(body.code), this.pin.code)) return json(res, 401, { error: '配对码无效、过期或尝试次数过多，请在电脑刷新配对码' });
        const token = randomBytes(32).toString('hex');
        const device = { id: id(), name: String(body.name || '手机').slice(0, 80), tokenHash: hash(token), createdAt: Date.now() };
        this.store.put('device', device); this.pin = null;
        return json(res, 200, { deviceId: device.id, token, serverId: this.serverId });
      }
      const tokenHash = hash((req.headers.authorization || '').replace(/^Bearer /, ''));
      const device = this.store.list('device').find(d => equalHash(d.tokenHash, tokenHash));
      if (!device) return json(res, 401, { error: '需要设备配对' });
      if (req.method === 'GET' && path === '/v1/connection') return json(res, 200, { connected: true, serverId: this.serverId, deviceId: device.id });
      const setting = path.match(/^\/v1\/chat-settings\/(persona|preset|roles?)$/);
      if (req.method === 'POST' && setting) {
        const body = await readJSON(req, (setting[1] === 'preset' ? 20 : 15) * 1024 * 1024);
        return json(res, 200, syncChatSetting(this.store, this.serverId, setting[1], body));
      }
      // A paired phone may change switches only. The library contents and
      // additions/deletions are still owned by the desktop.
      if (req.method === 'POST' && path === '/v1/world-info') {
        const {serverId, changes} = await readJSON(req,16384);
        if (serverId !== this.serverId || !Array.isArray(changes) || changes.length > 32 ||
            changes.some(c=>typeof c?.id!=='string' || c.id.length>128 || typeof c.enabled!=='boolean'))
          throw Error('世界书开关同步请求无效');
        this.store.transaction(()=>{
          for (const c of changes) {
            const book = this.store.get('world_info', c.id);
            if (book && book.enabled !== c.enabled) updateWorldInfo(this.store, c.id, {enabled:c.enabled});
          }
        });
        return json(res,200,{version:1,serverId:this.serverId,...worldInfoSnapshot(this.store)});
      }
      if (req.method === 'GET' && path === '/v1/world-info') {
        return json(res, 200, { version: 1, serverId: this.serverId, ...worldInfoSnapshot(this.store, url.searchParams.get('revision')) });
      }
      if (req.method === 'GET' && path === '/v1/voice') return json(res, 200, this.voice?.info() || { available: false });
      if (req.method === 'POST' && path === '/v1/voice') {
        if (!this.voice) return json(res, 503, { error: '电脑尚未启用本地新声线' });
        const body = await readJSON(req, 4096);
        return json(res, 202, this.voice.submit(device.id, body.text));
      }
      const voiceJob = path.match(/^\/v1\/voice\/([a-f0-9-]{36})(\/audio)?$/);
      if (voiceJob && this.voice) {
        const job = this.voice.get(device.id, voiceJob[1]);
        if (!job) return json(res, 404, { error: '语音任务不存在' });
        if (req.method === 'POST' && !voiceJob[2]) { this.voice.cancel(device.id, job.id); return json(res, 200, this.voice.view(job)); }
        if (req.method === 'GET' && voiceJob[2]) {
          if (job.status !== 'done') return json(res, 409, { error: '语音尚未生成' });
          const size = statSync(job.path).size;
          res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          const stream = createReadStream(job.path); stream.on('error', () => res.destroy()); stream.pipe(res); return;
        }
        if (req.method === 'GET') return json(res, 200, this.voice.view(job));
      }
      if (req.method === 'GET' && path === '/v1/sync-request') return json(res, 200, { chatSpaces:1, diarySummaries:1, request: this.request && !this.completed.has(device.id) && Date.now() - this.request.timestamp < 300000 ? this.request : null });
      if (req.method === 'POST' && path === '/v1/sync-complete') {
        const body = await readJSON(req, 50000);
        if (body.id && body.id === this.request?.id) this.completed.add(device.id);
        this.lastResult = { id: body.id || null, timestamp: Date.now(), device: device.name, result: body.result };
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/v1/role-override')
        return json(res,200,updatePhoneOverride(this.store,this.serverId,await readJSON(req,128*1024*1024)));
      if (path === '/v1/chat-spaces') {
        if (req.method === 'GET') return json(res,200,{serverId:this.serverId, spaces:this.store.list('slot')
          .filter(s=>isSpace(this.store,s)).map(({id,name,revision})=>({id,name,revision}))});
        if (req.method === 'POST') {
          const body = await readJSON(req,128*1024*1024);
          const merged = exchangeSpace(this.store,body);
          exchangeDiarySummary(this.store,this.serverId,merged,body);
          return json(res,200,merged);
        }
      }
      if (req.method === 'POST' && path === '/v1/chat-spaces/register')
        return json(res,200,registerSpace(this.store,device,await readJSON(req,128*1024*1024)));
      if (req.method === 'GET' && path === '/v1/slots') return json(res, 200, this.store.list('slot').filter(s => !desktopOnly(this.store,s)).map(s => ({ id: s.id, name: s.name, phoneSlot: phoneSlotNumber(s), occupied: hasSaveFile(s.save), revision: s.revision, updatedAt: s.updatedAt })));
      // A paired device can transfer message snapshots only after reconciling
      // this numbered slot. Recheck the binding after reading each upload.
      const chats = path.match(/^\/v1\/chat-history\/([1-9]|10|space)\/([\w-]+)(?:\/([\w.-]{1,160}))?$/);
      if (chats) {
        const [, number, slotId, id] = chats;
        const valid = () => {
          const slot = this.store.get('slot',slotId);
          return slot && slot.id===slotId && (number==='space' ? isSpace(this.store,slot) :
            phoneSlotNumber(slot) === Number(number) && !this.store.isDesktopPlaceholder(slot)) && slot.revision === url.searchParams.get('revision');
        };
        if (!valid()) return json(res,409,{error:'槽位已变化，请重新同步聊天记录'});
        if (req.method === 'GET') {
          if (!id) return json(res,200,historyIndex(this.store,slotId));
          const record = getHistory(this.store,slotId,id);
          return record ? json(res,200,record) : json(res,404,{error:'聊天记录已变化，请重新同步'});
        }
        if (req.method === 'POST' && !id) {
          const {record} = await readJSON(req,64 * 1024 * 1024);
          if (!valid()) return json(res,409,{error:'槽位已变化，请重新同步聊天记录'});
          return json(res,200,{changed:mergeHistory(this.store,slotId,[record])});
        }
        return json(res,405,{error:'聊天记录操作无效'});
      }
      const automatic = path.match(/^\/v1\/reconcile\/([1-9]|10)$/);
      if (automatic && req.method === 'POST') {
        const body=await readJSON(req,128*1024*1024);
        const merged=reconcile(this.store,Number(automatic[1]),body,device.id,body.chatSpaces===1 ? isSpace : undefined);
        if (body.chatSpaces===1 && merged.slotId) merged.profile=profileForPhone(this.store.get('slot',merged.slotId));
        exchangeDiarySummary(this.store,this.serverId,merged,body,Number(automatic[1]));
        return json(res,200,merged);
      }
      const missing = path.match(/^\/v1\/bootstrap\/([1-9]|10)$/);
      if (missing && req.method === 'POST') {
        const body = await readJSON(req);
        return json(res, 200, this.store.fillMissingPhoneSlot(Number(missing[1]), body.save));
      }
      const match = path.match(/^\/v1\/slots\/([^/]+)$/);
      if (match && desktopOnly(this.store,this.store.get('slot', match[1]))) return json(res, 404, { error: '槽位不存在' });
      if (match && req.method === 'GET') return json(res, 200, this.store.syncSnapshot(match[1]));
      if (match && req.method === 'POST') {
        const body = await readJSON(req);
        if (typeof body.baseRevision !== 'string') throw new Error('必须提供 baseRevision');
        const value = this.store.pushSnapshot(match[1], body.baseRevision, body, device.id);
        return json(res, value.conflict ? 409 : 200, value);
      }
      return json(res, 404, { error: '同步接口不存在' });
    } catch (e) { json(res, e.status || 400, { error: e.message }); }
  }
}
