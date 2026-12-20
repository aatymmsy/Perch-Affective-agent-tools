// Optional local process configured only on this computer. No cloud fallback.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export class LocalVoice {
  constructor(root, { spawnWorker = spawn } = {}) { this.root = root; this.spawnWorker = spawnWorker; this.jobs = new Map(); this.queue = []; this.child = null; this.active = null; }
  configuration() {
    const path = join(this.root, 'local-voice.json');
    if (!existsSync(path)) return null;
    const c = JSON.parse(readFileSync(path, 'utf8'));
    return c.enabled && existsSync(c.python) && existsSync(c.worker) ? c : null;
  }
  info() { return { available: Boolean(this.configuration()), voice: '芝士爪爪', engine: 'Qwen3-TTS', processing: Boolean(this.active), mode: 'pc-local' }; }
  submit(owner, text) {
    if (!this.configuration()) throw new Error('电脑尚未启用本地新声线');
    if (typeof text !== 'string' || !text.trim() || text.length > 160) throw new Error('每段语音需为 1～160 个字符');
    if (this.queue.length + Number(Boolean(this.active)) >= 12) throw new Error('语音队列已满，请稍后重试');
    for (const [id, job] of this.jobs) if (Date.now() - job.createdAt > 3600000 && job !== this.active) this.jobs.delete(id);
    const job = { id: randomUUID(), owner, text: text.trim(), status: 'queued', createdAt: Date.now() };
    this.jobs.set(job.id, job); this.queue.push(job); this.pump(); return this.view(job);
  }
  view(job) { return { id: job.id, status: job.status, error: job.error, seconds: job.seconds, elapsed: job.elapsed, cached: job.cached, voice: '芝士爪爪' }; }
  get(owner, id) { const j = this.jobs.get(id); return j?.owner === owner ? j : null; }
  cancel(owner, id) { const j = this.get(owner, id); if (j && j.status !== 'done') { j.status = 'cancelled'; this.queue = this.queue.filter(v => v !== j); } return j; }
  start() {
    if (this.child) return;
    const c = this.configuration(); if (!c) throw new Error('本地语音配置不可用');
    const child = this.spawnWorker(c.python, ['-u', c.worker], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    this.child = child;
    child.stderr.on('data', chunk => { try { appendFileSync(join(this.root, 'local-voice.log'), chunk); } catch {} });
    createInterface({ input: child.stdout }).on('line', line => {
      let result; try { result = JSON.parse(line); } catch { return; }
      const j = this.active; if (!j || result.id !== j.id) return;
      clearTimeout(this.deadline); this.active = null;
      if (j.status !== 'cancelled') Object.assign(j, result.error ? { status: 'error', error: result.error } : { status: 'done', path: result.path, seconds: result.seconds, elapsed: result.elapsed, cached: result.cached });
      this.pump();
    });
    const failed = () => {
      if (this.child !== child) return;
      this.child = null; clearTimeout(this.deadline);
      if (this.active && this.active.status !== 'cancelled') Object.assign(this.active, { status: 'error', error: '电脑语音进程已退出，请重试' });
      this.active = null;
      for (const j of this.queue) Object.assign(j, { status: 'error', error: '电脑语音进程已退出，请重试' });
      this.queue = [];
    };
    child.once('error', failed); child.once('exit', failed);
    child.stdin.on('error', failed);
  }
  pump() {
    clearTimeout(this.idle);
    if (this.active) return;
    const job = this.queue.shift();
    if (!job) { this.idle = setTimeout(() => this.close(), 600000); this.idle.unref(); return; }
    try {
      this.start(); this.active = job; job.status = 'generating';
      this.child.stdin.write(JSON.stringify({ id: job.id, text: job.text }) + '\n');
      this.deadline = setTimeout(() => { if (this.active === job) this.close('语音合成超时，请缩短文本后重试'); }, 240000);
      this.deadline.unref();
    } catch (e) { Object.assign(job, { status: 'error', error: e.message }); this.active = null; this.pump(); }
  }
  close(message = '电脑语音服务已停止') {
    clearTimeout(this.idle); clearTimeout(this.deadline);
    for (const j of [this.active, ...this.queue].filter(Boolean)) if (!['done', 'cancelled'].includes(j.status)) Object.assign(j, { status: 'error', error: message });
    this.active = null; this.queue = [];
    const child = this.child; this.child = null;
    if (child && process.platform === 'win32' && Number.isInteger(child.pid)) {
      // A Windows venv redirector owns a second Python process holding CUDA.
      const kill = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      kill.on('error', () => child.kill());
    } else child?.kill();
  }
}
