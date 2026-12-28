/*
 * ZYSse 增量解析器断言测试（无第三方依赖）
 * 运行：node frontend/tests/sse.test.js
 */
'use strict';

const assert = require('node:assert/strict');
const { createParser } = require('../sse.js');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok  ' + name);
  } catch (error) {
    console.error('FAIL  ' + name);
    throw error;
  }
}

function collect() {
  const events = [];
  return { events: events, onEvent: (name, payload) => events.push({ name: name, payload: payload }) };
}

console.log('ZYSse parser checks');

check('基本事件、注释与未知字段', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  parser.feed(': keep-alive\n\nevent: meta\ndata: {"mode":"extractive"}\n\nid: 7\nretry: 3000\ndata: {"text":"你"}\n\n');
  assert.deepEqual(c.events, [
    { name: 'meta', payload: { mode: 'extractive' } },
    { name: 'message', payload: { text: '你' } }
  ]);
});

check('逐字符（含 CRLF 跨 chunk 断开）仍准确派发', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  const wire = 'event: meta\r\ndata: {"mode":"llm","model":"deepseek-chat"}\r\n\r\nevent: delta\r\ndata: {"text":"你好"}\r\n\r\nevent: done\r\ndata: {"elapsed_ms":42}\r\n\r\n';
  for (const ch of wire) parser.feed(ch);
  parser.end();
  assert.equal(c.events.length, 3);
  assert.deepEqual(c.events[0], { name: 'meta', payload: { mode: 'llm', model: 'deepseek-chat' } });
  assert.deepEqual(c.events[1], { name: 'delta', payload: { text: '你好' } });
  assert.deepEqual(c.events[2], { name: 'done', payload: { elapsed_ms: 42 } });
});

check('多行 data 拼接成合法 JSON 并跨字节 chunk 到达', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  const json = JSON.stringify({ text: '多行 data 也可以拼成一个对象' });
  const cut = 8;
  const wire = Buffer.from('event: delta\r\ndata: ' + json.slice(0, cut) + '\r\ndata: ' + json.slice(cut) + '\r\n\r\nevent: done\ndata: {}\n\n', 'utf8');
  const decoder = new TextDecoder('utf-8');
  for (let i = 0; i < wire.length; i += 5) parser.feed(decoder.decode(wire.slice(i, i + 5), { stream: true }));
  parser.feed(decoder.decode());
  parser.end();
  assert.equal(c.events.length, 2);
  assert.equal(c.events[0].name, 'delta');
  assert.equal(c.events[0].payload.text, '多行 data 也可以拼成一个对象');
  assert.deepEqual(c.events[1], { name: 'done', payload: {} });
});

check('仅 CR 换行也能解析', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  parser.feed('event: delta\rdata: {"text":"a"}\r\r');
  parser.end();
  assert.deepEqual(c.events, [{ name: 'delta', payload: { text: 'a' } }]);
});

check('结束时可冲刷没有尾随空行的末尾事件', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  parser.feed('event: done\ndata: {"elapsed_ms":12}');
  assert.equal(c.events.length, 0);
  parser.end();
  assert.deepEqual(c.events, [{ name: 'done', payload: { elapsed_ms: 12 } }]);
});

check('非 JSON 的 data 以原始字符串回传（支持流式纯文本降级）', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  parser.feed('event: delta\ndata: 纯文本片段\n\n');
  assert.deepEqual(c.events, [{ name: 'delta', payload: '纯文本片段' }]);
});

check('空 data 行派发空对象，事件名在派发后重置', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  parser.feed('event: done\ndata:\n\ndata: {"text":"x"}\n\n');
  assert.deepEqual(c.events, [
    { name: 'done', payload: {} },
    { name: 'message', payload: { text: 'x' } }
  ]);
});

check('BOM 被忽略；feed 在 end 后不再产生事件；end 幂等', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  parser.feed('\uFEFFevent: delta\ndata: {"text":"ok"}\n\n');
  parser.end();
  parser.end();
  parser.feed('event: delta\ndata: {"text":"late"}\n\n');
  assert.deepEqual(c.events, [{ name: 'delta', payload: { text: 'ok' } }]);
});

check('一次 feed 中的多个事件按顺序派发，冒号后仅移除一个空格', () => {
  const c = collect();
  const parser = createParser({ onEvent: c.onEvent });
  parser.feed('data:  leading-space\n\ndata:no-space\n\n');
  assert.deepEqual(c.events.map((e) => e.payload), [' leading-space', 'no-space']);
});

check('回调异常按原样向上抛出，便于上层标记流失败', () => {
  const parser = createParser({ onEvent: () => { throw new Error('boom'); } });
  assert.throws(() => parser.feed('data: {"x":1}\n\n'), /boom/);
});

check('onError 选项可接管回调异常', () => {
  let captured = null;
  const parser = createParser({ onEvent: () => { throw new Error('handled'); }, onError: (error) => { captured = error.message; } });
  parser.feed('data: {"x":1}\n\n');
  assert.equal(captured, 'handled');
});

console.log('\n' + passed + ' checks passed.');
