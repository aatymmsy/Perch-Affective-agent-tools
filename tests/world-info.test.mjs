import assert from 'node:assert/strict';
import test from 'node:test';
import { parseWorldInfo, applyWorldInfo } from '../src/world-info.mjs';

const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const system = content => ({ role: 'system', content });
const entry = (content, data = {}) => ({ content, ...data });
const book = (entries, name = '测试', id = 'fixture') => ({ id, ...parseWorldInfo({ entries }, name) });
const ids = result => result.activated.map(row => row.entryId);
const marker = /^【世界书/u;

test('imports native IDs and preserves ST fields while prioritizing top-level native positions', () => {
  const source = { entries: {
    0: entry('第一条', { uid: 0, constant: true, position: 0, extensions: { position: 4, sticky: 2 }, comment: '设定' }),
    9: entry('关闭的指导', { uid: 9, disable: true, constant: true, position: 1, future_field: ['kept'] })
  } };
  const original = structuredClone(source);
  const imported = parseWorldInfo('\uFEFF' + JSON.stringify(source), 'C:\\Cards\\_ACG2.0.json');
  assert.equal(imported.name, '_ACG2.0');
  assert.deepEqual(imported.entries.map(row => [row.id, row.uid, row.position]), [['0', 0, 0], ['9', 9, 1]]);
  assert.equal(imported.entries[0].extensions.position, 4);
  assert.deepEqual(imported.entries[1].future_field, ['kept']);
  assert.deepEqual(source, original);

  const result = applyWorldInfo([user('普通消息')], [{ id: 'library-id', ...imported }]);
  assert.deepEqual(result.activated, [
    { bookId: 'library-id', entryId: '0', uid: 0, comment: '设定', reason: 'constant', position: 0 }
  ]);
  assert.match(result.messages[0].content, /只|仅/);
  assert.match(result.messages[0].content, /第一条/);
  assert.doesNotMatch(result.messages[0].content, /ACG2|设定/);
  assert.doesNotMatch(JSON.stringify(result.messages), /关闭的指导/);
});

test('imports embedded character books and rejects malformed or duplicate entries', () => {
  const imported = parseWorldInfo({ data: { character_book: { name: '书', entries: [
    entry('甲', { id: 41, keys: ['a'], secondary_keys: ['b'], enabled: true, position: 'after_char', insertion_order: 111,
      extensions: { scan_depth: 3, exclude_recursion: true, role: 2 } }),
    entry('乙', { enabled: false })
  ] } } });
  const [a, b] = imported.entries;
  assert.equal(imported.name, '书');
  assert.deepEqual([a.id, a.uid, a.key, a.keysecondary, a.position, a.order, a.scanDepth, a.excludeRecursion], ['41', 41, ['a'], ['b'], 1, 111, 3, true]);
  assert.equal(b.disable, true);
  for (const invalid of [null, 'not JSON', { entries: {} }, { entries: [null] }, { entries: [{ key: ['x'] }] }]) {
    assert.throws(() => parseWorldInfo(invalid), /世界书|SillyTavern/);
  }
  assert.throws(() => parseWorldInfo({ entries: [entry('甲', { uid: 1 }), entry('乙', { uid: 1 })] }), /重复/);
});

test('controls matching depth, whole words, case, basic regex and filters tool/internal text', () => {
  const testBook = book({
    1: entry('深度二', { key: ['needle'], scanDepth: 2 }),
    2: entry('深度一', { key: ['needle'], scanDepth: 1 }),
    3: entry('深度零', { key: ['needle'], scanDepth: 0 }),
    4: entry('区分大小写', { key: ['NEAR'], caseSensitive: true }),
    5: entry('匹配整个词', { key: ['near'], matchWholeWords: true }),
    6: entry('正则匹配', { key: ['/(not-there|NEARby)/i'] }),
    7: entry('跳过复杂正则', { key: ['/(near|near)+(a|a)+Z/'] }),
    8: entry('不扫描工具', { key: ['tool-only'] }),
    9: entry('中文匹配', { key: ['山谷'], caseSensitive: false }),
    10: entry('不扫描系统', { key: ['system-only'] }),
    11: entry('空白词不匹配', { key: ['', '  '] })
  });
  const messages = [
    system('system-only'),
    user('needle'),
    assistant('附近山谷：nearBy'),
    { role: 'tool', tool_call_id: '1', content: 'tool-only' },
    user('上条回复因输出长度限制中断。内部指令这里包含 tool-only')
  ];
  assert.deepEqual(ids(applyWorldInfo(messages, [testBook])), ['1', '6', '9']);
  assert.deepEqual(ids(applyWorldInfo(messages, [testBook], { history: [user('NEAR')] })), ['4', '5']);
});

test('secondary conditions use native logic IDs and forget empty secondary lists', () => {
  const testBook = book({
    0: entry('AND_ANY', { key: ['primary'], keysecondary: ['xx', 'zz'], selectiveLogic: 0 }),
    1: entry('NOT_ALL', { key: ['primary'], keysecondary: ['xx', 'zz'], selectiveLogic: 1 }),
    2: entry('NOT_ANY', { key: ['primary'], keysecondary: ['xx', 'zz'], selectiveLogic: 2 }),
    3: entry('AND_ALL', { key: ['primary'], keysecondary: ['xx', 'zz'], selectiveLogic: 3 }),
    4: entry('Empty', { key: ['primary'], keysecondary: [], selectiveLogic: 3 }),
    5: entry('Unfiltered', { key: ['primary'], keysecondary: ['missing'], selective: false, selectiveLogic: 3 })
  });
  const check = text => ids(applyWorldInfo([user(text)], [testBook]));
  assert.deepEqual(check('primary'), ['1', '2', '4', '5']);
  assert.deepEqual(check('primary xx'), ['0', '1', '4', '5']);
  assert.deepEqual(check('primary xx zz'), ['0', '3', '4', '5']);
  assert.deepEqual(check('xx zz'), []);
});

test('matches author-specified character sources and respects filters and generation triggers', () => {
  const testBook = book({
    0: entry('人设相关', { key: ['海边'], scanDepth: 0, matchScenario: true, characterFilter: { names: ['角色甲'], tags: ['标签甲'] }, triggers: ['regenerate'] }),
    1: entry('排除当前角色', { constant: true, characterFilter: { names: ['角色甲'], isExclude: true } }),
    2: entry('未开场景匹配', { key: ['海边'], scanDepth: 0 }),
    3: entry('描述相关', { key: ['听海'], matchCharacterDescription: true }),
    4: entry('延迟到下一轮', { key: ['听海'], matchCharacterDescription: true, triggers: ['continue'] })
  });
  const persona = { name: '角色甲', tags: ['标签甲'], scenario: '当前场景是海边', description: '常去听海' };
  assert.deepEqual(ids(applyWorldInfo([user('新输入')], [testBook], { persona, trigger: 'regenerate' })), ['0', '3']);
  assert.deepEqual(ids(applyWorldInfo([user('新输入')], [testBook], { persona, trigger: 'continue' })), ['3', '4']);
  assert.deepEqual(ids(applyWorldInfo([user('新输入')], [testBook], { persona: { ...persona, tags: [] }, trigger: 'regenerate' })), ['3']);
});

test('recursion reaches stable depth with prevent, exclude and delayed flags', () => {
  const testBook = book({
    0: entry('次级触发 排除触发 海报触发', { constant: true }),
    1: entry('三级触发', { key: ['次级触发'] }),
    2: entry('需等待', { key: ['三级触发'], delayUntilRecursion: 3 }),
    3: entry('不应由递归激活', { key: ['排除触发'], excludeRecursion: true }),
    4: entry('不再递归的目录 中止触发', { key: ['海报触发'], preventRecursion: true }),
    5: entry('不会读目录', { key: ['中止触发'] }),
    6: entry('外部直接触发', { key: ['开门'] })
  });
  const messages = [user('开门')];
  const result = applyWorldInfo(messages, [testBook], { recursive: true });
  assert.deepEqual(ids(result), ['0', '6', '1', '4', '2']);
  assert.deepEqual(result.activated.map(row => row.reason), ['constant', 'keyword', 'recursion', 'recursion', 'recursion']);
  assert.deepEqual(ids(applyWorldInfo(messages, [testBook])), ['0', '6']);
  assert.deepEqual(ids(applyWorldInfo(messages, [testBook], { recursive: false, maxRecursion: 5 })), ['0', '6']);
  assert.deepEqual(ids(applyWorldInfo(messages, [testBook], { maxRecursion: 1 })), ['0', '6', '1', '4']);
  assert.ok(ids(applyWorldInfo([user('开门且排除触发')], [testBook])).includes('3'));
});

test('probability repeats within one turn, improves across turns and respects the disabled switch', () => {
  const testBook = book({
    0: entry('高低概率示例', { constant: true, probability: 50, useProbability: true }),
    1: entry('零概率', { constant: true, probability: 0, useProbability: true }),
    2: entry('关闭概率', { constant: true, probability: 0, useProbability: false })
  });
  const outcomes = [];
  for (let i = 0; i < 25; i++) {
    const options = { turnId: 'turn-' + i };
    const result = applyWorldInfo([user('下一轮')], [testBook], options);
    assert.deepEqual(result, applyWorldInfo([user('下一轮')], [testBook], options));
    assert.ok(!ids(result).includes('1') && ids(result).includes('2'));
    outcomes.push(ids(result).includes('0'));
  }
  assert.deepEqual(new Set(outcomes), new Set([false, true]));
});

test('preserves context order, depth roles, native macro text and book-specific UIDs', () => {
  const a = book({
    0: entry('人物前高优先', { constant: true, position: 0, order: 100 }),
    1: entry('人物前低优先', { constant: true, position: 0, order: 20 }),
    2: entry('人物后 {{run::never}}', { constant: true, position: 1, order: 0 }),
    3: entry('作者注记位置没有锚点', { constant: true, position: 2 }),
    4: entry('词性示例', { constant: true, position: 4, depth: 1, role: 1 }),
    5: entry('末尾深度零', { constant: true, position: 4, depth: 0, role: 2 }),
    6: entry('宏出口', { constant: true, position: 7, outletName: 'custom' })
  }, 'A', 'a-id');
  const b = book({ 0: entry('另一书同条号', { constant: true, position: 1 }) }, 'B', 'b-id');
  const messages = [system('顶层规则'), system('本会话人设（固定快照）：\n角色甲'), system('工具环境'), user('历史甲'), assistant('历史乙'), user('最新')];
  const original = structuredClone(messages);
  const result = applyWorldInfo(messages, [a, b]);
  assert.deepEqual(messages, original);
  const parts = result.messages.map(row => [row.role, row.content.split('\n').at(-1)]);
  assert.deepEqual(parts, [
    ['system', '顶层规则'], ['system', '人物前低优先'], ['system', '人物前高优先'], ['system', '角色甲'],
    ['system', '人物后 {{run::never}}'], ['system', '另一书同条号'], ['system', '工具环境'],
    ['user', '历史甲'], ['assistant', '历史乙'], ['user', '词性示例'], ['user', '最新'],
    ['assistant', '末尾深度零']
  ]);
  assert.ok(result.activated.some(row => row.bookId === 'a-id' && row.entryId === '0'));
  assert.ok(result.activated.some(row => row.bookId === 'b-id' && row.entryId === '0'));
  assert.deepEqual(ids(applyWorldInfo([], [b], { personaIndex: 1 })), ['0']);
  assert.match(applyWorldInfo([], [b], { personaIndex: 1 }).messages[0].content, /另一书同条号/);
});

test('serialized request budget favors constants and direct higher order matches, never inserts partial content', () => {
  const a = book({
    0: entry('不带截断的常驻条目', { constant: true, order: 0, position: 0 }),
    1: entry('靠后影响较大的普通条目', { key: ['门'], order: 3 }),
    2: entry('本应被预算排除的条目'.repeat(4), { key: ['门'], order: 2, ignoreBudget: true }),
    3: entry('提早耗尽预算的话术'.repeat(8), { key: ['门'], order: 1 })
  });
  const messages = [system('顶层规则'), user('门')];
  const initial = applyWorldInfo(messages, [a]);
  const firstTwo = initial.messages.filter(row => marker.test(row.content)).slice(0, 2);
  const maxChars = firstTwo.reduce((total, row) => total + JSON.stringify(row).length + 1, 0);
  const limited = applyWorldInfo(messages, [a], { maxChars });
  assert.deepEqual(ids(limited), ['0', '1']);
  assert.ok(JSON.stringify(limited.messages).length - JSON.stringify(messages).length <= maxChars);
  assert.deepEqual(applyWorldInfo(messages, [a], { maxChars: 0 }), { messages, activated: [] });
});

test('同名不合并整本，仅已命中且实际投放的相同正文去重',()=>{
  const local=book([entry('重复\r\n正文',{constant:true}),entry('另一条',{key:['未命中']}),entry('局部独有',{constant:true})],'同名','local');
  const global=book([entry('  重复\n正文 ',{constant:true}),entry('另一条',{constant:true}),entry('全局独有',{constant:true})],'同名','global');
  const result=applyWorldInfo([user('你好')],[local,global]);
  assert.equal(result.activated.length,4);
  const body=result.messages.map(m=>m.content).join('\n');
  for(const part of ['重复','另一条','局部独有','全局独有']) assert.equal(body.split(part).length,2);
});
