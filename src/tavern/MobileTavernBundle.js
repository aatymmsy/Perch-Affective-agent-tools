/* Read a user-created Tavern ZIP in the WebView. Never write archive paths to disk. */
(function () {
  'use strict';
  if (window.MeijuTavernBundle) return;
  const MiB = 1024 * 1024;
  const maxBytes = { jsonl: 48 * MiB, png: 32 * MiB, json: 16 * MiB };
  function invalid() { throw new Error('ZIP 结构损坏或文件信息不一致，请重新打包'); }
  function tooLarge() { throw new Error('ZIP 的大小、文件数量或解压量超过手机端限制，请解压后分开选择文件'); }
  const part = async (file, start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer());
  const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.length);

  function pathFor(bytes, utf8) {
    let path;
    try { path = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch {
      if (utf8) invalid();
      // Some Windows ZIP tools write local Chinese filenames without the UTF-8 flag.
      try { path = new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
      catch { throw new Error('无法识别 ZIP 文件名，请使用 UTF-8 重新打包'); }
    }
    path = path.normalize('NFC').replace(/\\/g, '/');
    const parts = path.replace(/\/$/, '').split('/');
    if (parts.some(p => !p || /[.: ]$|[:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(p))) {
      throw new Error('ZIP 中包含不安全的路径，请仅打包普通文件和文件夹');
    }
    return path;
  }

  // Read the central directory first, so declared sizes can be bounded before inflation.
  async function directory(file) {
    if (file.size > 64 * MiB) tooLarge();
    const start = Math.max(0, file.size - 22 - 65535);
    const tail = view(await part(file, start, file.size));
    let end = tail.byteLength - 22;
    while (end >= 0 && (tail.getUint32(end, true) !== 0x06054b50 ||
        end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength)) end--;
    if (end < 0) throw new Error('未找到完整的 ZIP，请检查文件是否下载完整');
    const count = tail.getUint16(end + 10, true);
    const size = tail.getUint32(end + 12, true), offset = tail.getUint32(end + 16, true);
    if (tail.getUint32(end + 4, true) || tail.getUint16(end + 8, true) !== count ||
        count === 65535 || size === 0xffffffff || offset === 0xffffffff) {
      throw new Error('不支持分卷 ZIP 或 ZIP64，请解压后分开选择文件');
    }
    if (count > 128 || size > 2 * MiB) tooLarge();
    if (offset + size !== start + end) invalid();
    const bytes = await part(file, offset, offset + size), data = view(bytes);
    const names = new Set(), entries = [];
    let pos = 0, total = 0;
    for (let i = 0; i < count; i++) {
      if (pos + 46 > size || data.getUint32(pos, true) !== 0x02014b50) invalid();
      const short = n => data.getUint16(pos + n, true), int = n => data.getUint32(pos + n, true);
      const flags = short(8), method = short(10), packed = int(20), length = int(24);
      const nameSize = short(28), next = pos + 46 + nameSize + short(30) + short(32);
      if (next > size || short(34) !== 0 || int(42) >= offset) invalid();
      if (flags & ~0x080e || ![0, 8].includes(method)) {
        throw new Error('仅支持未加密的普通 ZIP（存储或 Deflate），请解压后分开选择文件');
      }
      const kind = (int(38) >>> 16) & 0xf000;
      if (kind && kind !== 0x8000 && kind !== 0x4000) throw new Error('ZIP 中不允许链接或特殊文件');
      if (nameSize > 2048) tooLarge();
      const rawName = bytes.subarray(pos + 46, pos + 46 + nameSize);
      const path = pathFor(rawName, flags & 0x0800), key = path.replace(/\/$/, '').toLowerCase();
      if (names.has(key)) throw new Error('ZIP 中存在重复路径，请移除重名文件');
      names.add(key);
      if (method === 0 && packed !== length || path.endsWith('/') && length) invalid();
      const name = path.split('/').at(-1);
      const ignored = /(^|\/)(__MACOSX|\._[^/]*|\.DS_Store|Thumbs\.db)(\/|$)/i.test(path);
      const ext = !ignored && /\.(jsonl|json|png)$/i.exec(name)?.[1].toLowerCase();
      total += length;
      if (total > 96 * MiB || length > MiB + 300 * packed || (ext && length > maxBytes[ext])) tooLarge();
      entries.push({ name, rawName, ignored, ext, flags, method, packed, length, crc: int(16), offset: int(42) });
      pos = next;
    }
    if (pos !== size) invalid();
    // Cross-check local headers and reject overlapping or redirected members.
    const sorted = entries.slice().sort((a, b) => a.offset - b.offset);
    for (const [i, item] of sorted.entries()) {
      const bytes = await part(file, item.offset, item.offset + 30 + item.rawName.length);
      const local = view(bytes), limit = sorted[i + 1]?.offset ?? offset;
      if (bytes.length !== 30 + item.rawName.length || local.getUint32(0, true) !== 0x04034b50 ||
          local.getUint16(6, true) !== item.flags || local.getUint16(8, true) !== item.method ||
          local.getUint16(26, true) !== item.rawName.length ||
          !item.rawName.every((b, n) => b === bytes[30 + n])) invalid();
      item.start = item.offset + bytes.length + local.getUint16(28, true);
      const end = item.start + item.packed;
      if (end > limit) invalid();
      const same = (d, n) => d.byteLength >= n + 12 && d.getUint32(n, true) === item.crc &&
        d.getUint32(n + 4, true) === item.packed && d.getUint32(n + 8, true) === item.length;
      if (item.flags & 8) {
        const desc = view(await part(file, end, Math.min(limit, end + 16)));
        if (!same(desc, 0) && !(desc.byteLength === 16 && desc.getUint32(0, true) === 0x08074b50 && same(desc, 4))) invalid();
      } else if (!same(local, 14)) invalid();
    }
    return entries;
  }

  const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
    return n;
  });
  async function unpack(file, item) {
    const input = file.slice(item.start, item.start + item.packed);
    let bytes;
    if (!item.method) bytes = new Uint8Array(await input.arrayBuffer());
    else {
      let stream;
      try { stream = new DecompressionStream('deflate-raw'); }
      catch { throw new Error('当前 WebView 不支持解压 Deflate，请解压后分开选择文件'); }
      const reader = input.stream().pipeThrough(stream).getReader();
      bytes = new Uint8Array(item.length);
      let offset = 0;
      while (true) {
        let step;
        try { step = await reader.read(); }
        catch { throw new Error(item.name + ' 解压失败，请重新打包'); }
        if (step.done) break;
        if (offset + step.value.length > bytes.length) {
          await reader.cancel().catch(() => {});
          invalid();
        }
        bytes.set(step.value, offset);
        offset += step.value.length;
      }
      if (offset !== item.length) invalid();
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
    if (bytes.length !== item.length || ((crc ^ 0xffffffff) >>> 0) !== item.crc) {
      throw new Error(item.name + ' 校验失败，请重新打包');
    }
    return bytes;
  }

  function decode(bytes, name) {
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
      : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
    catch { throw new Error(name + ' 编码不正确，请另存为 UTF-8'); }
  }
  function kindOf(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
    if (data.gameData || raw.gameData) throw new Error('ZIP 中包含整槽备份，请使用整槽导入');
    const has = keys => keys.some(key => Object.hasOwn(data, key) || Object.hasOwn(raw, key));
    const isCard = /^chara_card_v[23]$/i.test(raw.spec) || has([
      'char_name','character_name','charName','characterName','char_persona',
      'char_description','character_description','personality','char_personality','scenario','world_scenario',
      'first_mes','char_greeting','greeting','first_message','firstMessage','firstMes','alternate_greetings',
      'mes_example','example_dialogue','characters','roles'
    ]);
    const isBook = has(['entries']);
    const isPreset = has(['prompts','prompt_order']);
    if (Number(isCard) + Number(isBook) + Number(isPreset) > 1) throw new Error('文件类型不明确，请分别导入角色卡、世界书与预设');
    if (isBook) return 'book';
    if (isCard) return 'card';
    if (isPreset || has(['temperature','top_p','frequency_penalty','presence_penalty','max_tokens','openai_max_tokens'])) return 'preset';
    if (data.character_book?.entries) return 'book';
    if (has(['description','persona','system_prompt','post_history_instructions','name'])) return 'card';
  }

  async function read(file) {
    const entries = await directory(file);
    const chats = entries.filter(item => item.ext === 'jsonl');
    if (chats.length > 1) throw new Error('ZIP 中需要且只能有一份 JSONL 聊天记录');
    const result = { books: [], warnings: [] };
    let ignored = 0;
    for (const item of entries) {
      if (item.ignored || !item.name) continue;
      if (!item.ext) { ignored++; continue; }
      const bytes = await unpack(file, item);
      if (item.ext === 'jsonl') {
        if (result.chat) throw new Error('ZIP 中有多份聊天，请一次导入一份');
        result.chat = decode(bytes, item.name);
        if (!result.chat.trim()) throw new Error('ZIP 中的 JSONL 聊天记录为空');
        continue;
      }
      let kind = 'card', raw;
      if (item.ext === 'json') {
        const content = decode(bytes, item.name);
        try { raw = JSON.parse(content); }
        catch { throw new Error(item.name + ' 不是有效的 JSON'); }
        if (window.MeijuTavernArchive?.messageList?.(raw)) {
          if (result.chat) throw new Error('ZIP 中有多份聊天，请一次导入一份');
          result.chat=content;
          continue;
        }
        kind = kindOf(raw);
      }
      if (kind === 'card') {
        if (result.card) throw new Error('ZIP 中有多张角色卡，请只保留一张 PNG 或 JSON 角色卡');
        result.card = await window.MeijuTavernCard.read(new File([bytes], item.name));
      } else if (kind === 'preset') {
        if (result.preset) throw new Error('ZIP 中有多份预设，请只保留一份聊天补全预设');
        result.preset = window.MeijuTavernPreset.parse(raw, item.name);
      } else if (kind === 'book') {
        const book = raw.character_book ?? raw.data?.character_book ?? (raw.data?.entries ? raw.data : raw);
        const parsed = window.MeijuWorldInfoEngine.parseWorldInfo(book, item.name);
        if (!book.name) book.name = parsed.name;
        result.books.push(book);
      } else ignored++;
    }
    if (!result.chat) throw new Error('ZIP 中没有找到 JSON 或 JSONL 聊天记录');
    if (result.books.length + (result.card?.data.character_book?.entries ? 1 : 0) > 32) {
      throw new Error('关联世界书加上内嵌世界书最多支持 32 本，请减少后重试');
    }
    if (ignored) result.warnings.push('已跳过 ' + ignored + ' 个无关文件');
    return result;
  }
  window.MeijuTavernBundle = Object.freeze({ read });
})();
