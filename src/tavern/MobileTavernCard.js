/* Local character-card import. Keep card data inert, including any extension scripts. */
(function () {
  'use strict';
  if (window.MeijuTavernCard) return;

  const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
  const nonempty = value => typeof value === 'string' && value.trim();
  const fields = {
    name: ['char_name', 'character_name', 'charName', 'characterName', '姓名', '名字', '角色名', '名称'],
    description: ['char_persona', 'persona', 'char_description', 'character_description', 'profile', 'bio', 'backstory', '人设', '描述', '人设描述', '角色描述', '角色设定', '设定', '背景'],
    personality: ['char_personality','性格','个性'],
    scenario: ['world_scenario','情景','场景','世界观'],
    first_mes: ['char_greeting', 'greeting', 'first_message', 'firstMessage', 'firstMes','opening','开场白','问候语'],
    mes_example: ['example_dialogue', 'example_messages', 'mesExample','示例对话','对话示例'],
    creator_notes: ['creatorcomment', 'creatorNotes'],
    system_prompt: ['systemPrompt','系统提示词'],
    post_history_instructions: ['postHistoryInstructions'],
  };

  function parse(raw, fallbackName) {
    if (Array.isArray(raw) && raw.length === 1) raw=raw[0];
    if (typeof raw === 'string' && raw.trim()) raw={description:raw.trim()};
    if (!isObject(raw)) throw new Error('请选择单张角色卡的 JSON 文件');
    const container = isObject(raw.data) ? raw.data : raw;
    const wrapped = [container.character,container.card,container.character_card,container['角色卡']].find(isObject);
    const source = isObject(wrapped?.data) ? wrapped.data : wrapped || container;
    if (container.gameData) throw new Error('这是整槽备份，请使用整槽导入');
    if (source.gameData || raw.gameData) throw new Error('这是整槽备份，请使用整槽导入');
    if (source.prompts || source.prompt_order || source.entries || raw.prompts || raw.prompt_order) {
      throw new Error('请选择角色卡，预设和世界书需要分别导入');
    }
    // A V2/V3 export can contain an older flat copy. The nested card wins.
    const data = { ...source };
    function pick(...keys) {
      for (const obj of [source, raw]) {
        for (const key of keys) {
          const value = obj[key];
          if (typeof value === 'string' ? value.trim() : value != null) return value;
        }
        if (typeof obj[keys[0]] === 'string') return ''; // Explicitly cleared in this version.
      }
    }
    for (const [key, aliases] of Object.entries(fields)) {
      const value = pick(key, ...aliases);
      data[key] = typeof value === 'string' ? value :
        Array.isArray(value) && value.every(v=>typeof v==='string') ? value.join('\n') :
        ['description','personality','scenario'].includes(key) && isObject(value) ? JSON.stringify(value,null,2) : '';
    }
    const greetings = pick('alternate_greetings', 'alternateGreetings');
    data.alternate_greetings = (Array.isArray(greetings) ? greetings : [greetings]).filter(nonempty);
    const tags = pick('tags');
    data.tags = (typeof tags === 'string' ? tags.split(',') : Array.isArray(tags) ? tags : [])
      .filter(nonempty).map(tag => tag.trim());
    const book = pick('character_book', 'characterBook');
    if (isObject(book)) data.character_book = book;
    const extensions = pick('extensions');
    data.extensions = isObject(extensions) ? extensions : {};

    const group = [data.characters, data.roles].some(items =>
      nonempty(items) || items && typeof items === 'object' && Object.keys(items).length);
    if (!Object.keys(fields).some(key => nonempty(data[key])) && !data.alternate_greetings.length && !group) {
      throw new Error('JSON 中没有可用的角色卡字段');
    }
    data.name = data.name.trim() || fallbackName || '未命名角色';
    return { name: data.name, data, raw };
  }

  function expand(text, { character, user } = {}) {
    return String(text ?? '').replace(/\{\{\s*(char|character|user)\s*\}\}|<(bot|char|user)>/gi,
      (token, macro, tag) => ((macro || tag).toLowerCase() === 'user' ? user : character) ?? token);
  }

  function decode(bytes) {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
    catch { throw new Error('无法识别文字编码，请另存为 UTF-8'); }
  }

  // Only read PNG text chunks. Never decode pixels or inflate unrelated metadata.
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  function cardChunks(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ccv3 = [], chara = [];
    for (let pos = signature.length; pos + 12 <= bytes.length;) {
      const size = view.getUint32(pos);
      const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
      const start = pos + 8;
      pos += size + 12; // length, type, payload, CRC
      if (pos > bytes.length) break;
      if (type === 'IEND') return ccv3.concat(chara);
      if (!['tEXt', 'zTXt', 'iTXt'].includes(type)) continue;
      const chunk = bytes.subarray(start, start + size);
      const end = chunk.subarray(0, 6).indexOf(0);
      if (end < 0) continue;
      const key = String.fromCharCode(...chunk.subarray(0, end)).toLowerCase();
      if (key === 'ccv3' || key === 'chara') {
        (key === 'ccv3' ? ccv3 : chara).push({ type, payload: chunk.subarray(end + 1) });
      }
    }
    throw new Error('PNG 文件不完整，请重新导出角色卡');
  }

  // A small zTXt/iTXt record may expand far beyond the PNG (or its containing ZIP).
  // Share the allowance across V3/V2 fallback attempts, without limiting image pixels.
  async function inflateText(payload, budget) {
    let pos = 0;
    const compressed = new ReadableStream({
      pull(controller) {
        if (pos >= payload.length) return controller.close();
        controller.enqueue(payload.subarray(pos, pos + 8192));
        pos += 8192;
      }
    });
    const reader = compressed.pipeThrough(new DecompressionStream('deflate')).getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      budget.left -= value.byteLength;
      if (budget.left < 0) {
        await reader.cancel().catch(() => {});
        throw new Error('PNG 内嵌角色卡解压后超过 16 MiB，请直接导入 JSON 角色卡');
      }
      chunks.push(value);
      size += value.byteLength;
    }
    const data = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
    return data;
  }

  async function readChunk({ type, payload }, budget) {
    let compressed = false;
    if (type === 'zTXt') {
      if (payload[0] !== 0) throw new Error('压缩方式有误');
      compressed = true;
      payload = payload.subarray(1);
    } else if (type === 'iTXt') {
      if (payload[0] > 1 || payload[1] !== 0) throw new Error('压缩方式有误');
      compressed = payload[0] === 1;
      const language = payload.indexOf(0, 2);
      const translatedKey = payload.indexOf(0, language + 1);
      if (language < 0 || translatedKey < 0) throw new Error('文本块有误');
      payload = payload.subarray(translatedKey + 1);
    }
    if (compressed) payload = await inflateText(payload, budget);
    const text = decode(payload).trim();
    if (text.startsWith('{')) return JSON.parse(text);
    const binary = atob(text);
    const json = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) json[i] = binary.charCodeAt(i);
    return JSON.parse(decode(json));
  }

  async function read(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const filename = file.name || '';
    const fallbackName = filename.replace(/\.[^.]+$/, '').trim();
    if (signature.every((byte, i) => bytes[i] === byte)) {
      const chunks = cardChunks(bytes);
      if (!chunks.length) throw new Error('这张 PNG 没有内嵌角色卡，请选择酒馆导出的原图');
      const budget = { left: 16 * 1024 * 1024 };
      for (const chunk of chunks) {
        // A damaged or unsupported V3 chunk may still have a valid V2 fallback.
        try { return parse(await readChunk(chunk, budget), fallbackName); }
        catch (error) { if (budget.left < 0) throw error; }
      }
      throw new Error('PNG 角色卡数据损坏或无法解压，请重新导出 PNG 或 JSON');
    }
    if (/\.png$/i.test(filename) || file.type === 'image/png') throw new Error('PNG 文件头有误，请选择角色卡原图');
    if (file.type?.startsWith('image/') || /\.(webp|jpe?g|gif)$/i.test(filename)) {
      throw new Error('图片角色卡只支持酒馆导出的 PNG 原图');
    }
    const text = decode(bytes);
    if (!text.trim()) throw new Error('人设文件是空的');
    if (/\.(txt|md|markdown)$/i.test(filename)) {
      const card = parse({ name: fallbackName, description: text.trim() });
      return { ...card, raw: text };
    }
    let raw;
    try { raw = JSON.parse(text); }
    catch { throw new Error('JSON 格式有误，请选择 PNG、JSON、TXT 或 MD 角色卡'); }
    return parse(raw, fallbackName);
  }

  // Keep switches in the card metadata. Editing them must not change the
  // character identity, imported transcript or the original book entries.
  function localBooks(record) {
    const meta = record?.meiju || {};
    const attached = Array.isArray(meta.books) ? meta.books : [];
    return [record?.data?.character_book, ...attached].flatMap((source, i) => {
      if (!source?.entries || typeof source.entries !== 'object') return [];
      const key = i ? 'attached-'+(i-1) : 'embedded';
      const enabled = meta.bookPrefs?.[key]?.enabled ?? (i ? true : meta.withBook !== false);
      const name = String(source.name || (i ? '附加世界书 '+i : record.data.name || '角色卡')).slice(0,160);
      return [{key, name, enabled:enabled !== false, entryCount:Object.keys(source.entries).length, source}];
    });
  }
  function setBook(record, key, enabled, timestamp) {
    if (typeof enabled !== 'boolean' || !localBooks(record).some(b=>b.key===key)) throw Error('局部世界书已变化，请重新打开');
    const meta = record.meiju ||= {};
    const prefs = meta.bookPrefs ||= {};
    const previous = prefs[key]?.timestamp || 0;
    prefs[key] = {enabled, timestamp:timestamp ?? Math.max(Date.now(),previous+1)};
    if (key === 'embedded') meta.withBook = enabled;
  }

  window.MeijuTavernCard = Object.freeze({ read, parse, expand, decode, localBooks, setBook });
})();
