import test from 'node:test';
import assert from 'node:assert/strict';
import '../public/sync-engine.js';

const engine = globalThis.MeijuSyncEngine;
const notes = (user, reply = '') => engine.chatNotes(user,reply,{userName:'小宁',timestamp:123});
const signed = (...texts) => '好。<记忆>' + JSON.stringify(texts.map(text=>({speaker:'阿梨',text}))) + '</记忆>';

test('反问里包含“不喜欢”也不能推出偏好，随口示爱和未确认的提议跳过',()=>{
  for (const input of [
    '喜不喜欢我呀', '你喜不喜欢喝咖啡', '你喜欢我哪一点呀', '你不是不喜欢牛奶吗，怎么又喝了',
    '别忘了你做饭是谁教的', '我们堆雪人吧', '我喜欢你呀', '我不爱你', '我今天不喝咖啡',
    '我喜欢这样', '如果我喜欢花茶就好了', '（抱抱）', '记住，我的密码是模拟值', '你还记得我在学什么吗',
    '（今天我在学 Java）', '「我喜欢紫色」是台词', '\x60\x60\x60text\n我喜欢紫色。\n\x60\x60\x60'
  ]) assert.deepEqual(notes(input),[],input);
  assert.deepEqual(notes('喜不喜欢红茶',signed('小宁不喜欢红茶。')),[]);
  assert.deepEqual(notes('我喜欢红茶，这条别记。',signed('小宁喜欢红茶。')),[]);
  assert.deepEqual(notes('记住，我喜欢红茶。别记住这句。'),[]);
  assert.deepEqual(notes('早呀',signed('小宁刚才亲了我一下。','刚才我们牵手了。')),[]);
  assert.deepEqual(notes('早呀','<think>'+signed('小宁下周出差。')+'</think>早上好。'),[]);
});

test('日常偏好、进展、计划及共同经历均可单独写入，保留事实和时态',()=>{
  for(const [input,part,kind] of [
    ['我真的很喜欢 Python。','喜欢 Python','fact'],
    ['我养了一只叫豆豆的猫。','豆豆的猫','fact'],
    ['我下周一有面试。','下周一有面试','event'],
    ['我不喜欢喝牛奶。','我不喜欢喝牛奶','fact'],
    ['我喜欢红茶，你呢？','我喜欢红茶','fact'],
    ['我喝咖啡不加糖。','不加糖','fact'],
    ['我每天晚上练半小时吉他。','练半小时吉他','fact'],
    ['我对花生过敏。','花生过敏','fact'],
    ['我正在学 Java。','学 Java','event'],
    ['我终于把程序修好了！','修好了','event'],
    ['明天我要去考英语四级。','明天我要去考英语四级','event'],
    ['我们约好下周一起逛书店。','约好下周一起逛书店','event'],
    ['（在雪地里追着大福……）','在雪地里追着大福','event'],
    ['我们今天一起堆了雪人。','堆了雪人','event'],
    ['我们正式在一起了。','正式在一起','event']
  ]) {
    const rows=notes(input);
    assert.equal(rows.length,1,input);
    assert.equal(rows[0].kind,kind,input);
    assert.ok(rows[0].content.startsWith('小宁：') && rows[0].content.includes(part));
    assert.equal(rows[0].timestamp,123);
  }
});

test('角色标签不会盖过明确嘱托，重复的事实只保留一份，每轮总计两条',()=>{
  const combined=notes('记住，我喝咖啡不加糖。',signed('小宁喜欢骑车。','小宁准备去书店。'));
  assert.equal(combined.length,2);
  assert.equal(combined[0].content,'小宁：我喝咖啡不加糖。');
  assert.match(combined[0].source,/明确嘱托/);
  assert.match(combined[1].source,/角色记忆/);
  const same=notes('我喜欢吃草莓。',signed('哥哥喜欢吃草莓。'));
  assert.equal(same.length,1);
  assert.equal(same[0].content,'阿梨：哥哥喜欢吃草莓。');
  assert.equal(notes('我喜欢吃草莓。',signed('哥哥刚才亲了我一下。'))[0].kind,'fact');
  assert.equal(notes('我喜欢奶茶。我在学吉他。记住，明天去看展。')[0].content,'小宁：明天去看展。');
  assert.deepEqual(notes([{type:'text',text:'记住，我喝咖啡不加糖。'}]),notes('记住，我喝咖啡不加糖。'));
});
