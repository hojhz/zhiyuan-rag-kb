/*
 * 知渊 Mock API 联调冒烟测试（零依赖）
 * 运行：先启动 node frontend/tests/mock-server.js 18761，再运行本脚本。
 * 说明：验证的是 frontend/tests/mock-server.js 对 API 契约的模拟，不代表真实后端。
 */
'use strict';

const assert = require('node:assert/strict');
const { createParser } = require('../sse.js');

const BASE = process.env.ZY_MOCK_URL || 'http://127.0.0.1:18761';
let passed = 0;
async function step(name, fn) {
  try { await fn(); passed += 1; console.log('  ok  ' + name); }
  catch (error) { console.error('FAIL  ' + name); throw error; }
}
async function json(method, path, body) {
  const init = { method, headers: {} };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE + path, init);
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch (_error) { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function streamChat(body, onEvent) {
  const controller = new AbortController();
  const res = await fetch(BASE + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(Object.assign({ stream: true }, body)), signal: controller.signal });
  assert.equal(res.status, 200, 'chat status');
  assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'), 'chat content-type');
  const events = [];
  const parser = createParser({ onEvent: (name, payload) => { events.push({ name, payload }); if (onEvent) onEvent(name, payload, controller); } });
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) { parser.feed(decoder.decode()); parser.end(); break; }
      parser.feed(decoder.decode(chunk.value, { stream: true }));
    }
  } catch (error) {
    if (!(error && error.name === 'AbortError')) throw error;
  }
  return { events, aborted: controller.signal.aborted };
}

(async () => {
  console.log('ZHIYUAN mock API smoke checks');
  await fetch(BASE + '/__test/reset', { method: 'POST' });

  await step('静态资源（含 sse.js / favicon.svg）可访问', async () => {
    for (const asset of ['/index.html', '/styles.css', '/markdown.js', '/sse.js', '/app.js', '/favicon.svg', '/']) {
      const res = await fetch(BASE + asset);
      assert.equal(res.status, 200, asset);
      const text = await res.text();
      assert.ok(text.length > 50, asset + ' 内容为空');
    }
  });

  await step('GET /health 初始为本地抽取模式', async () => {
    const { data } = await json('GET', '/api/health');
    assert.equal(data.status, 'ok');
    assert.equal(data.mode, 'extractive');
    assert.equal(data.llm_configured, false);
    assert.equal(data.model, null);
  });

  await step('GET /api/kbs 返回 3 个知识库及统计', async () => {
    const { data } = await json('GET', '/api/kbs');
    assert.equal(data.items.length, 3);
    const rag = data.items.find((kb) => kb.id === 'kb_rag');
    assert.ok(rag.doc_count >= 3 && rag.chunk_count > 0);
  });

  await step('SSE /api/chat：meta（CRLF + 多行 data）→ delta → done', async () => {
    const { events } = await streamChat({ kb_id: 'kb_rag', question: '什么是 RAG？', top_k: 3, history: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好！' }] });
    const names = events.map((e) => e.name);
    assert.equal(names[0], 'meta');
    assert.equal(names[names.length - 1], 'done');
    assert.ok(names.filter((n) => n === 'delta').length > 20, 'delta 数量偏少');
    const meta = events.find((e) => e.name === 'meta').payload;
    assert.equal(meta.mode, 'extractive');
    assert.equal(meta.no_result, false);
    assert.ok(meta.citations.length >= 2);
    assert.ok(meta.citations.every((c) => c.index >= 1 && c.chunk_id && c.doc_id && c.doc_title && typeof c.content === 'string'));
    const answer = events.filter((e) => e.name === 'delta').map((e) => e.payload.text).join('');
    assert.ok(answer.includes('RAG') && answer.includes('[1]'));
    assert.ok(answer.includes('```js'));
    const done = events.find((e) => e.name === 'done').payload;
    assert.ok(Number.isFinite(done.elapsed_ms) && done.elapsed_ms >= 0);
  });

  await step('SSE /api/chat：空知识库返回 no_result 且无引用', async () => {
    const { events } = await streamChat({ kb_id: 'kb_empty', question: '这里有什么内容？' });
    const meta = events.find((e) => e.name === 'meta').payload;
    assert.equal(meta.no_result, true);
    assert.deepEqual(meta.citations, []);
    assert.ok(events.some((e) => e.name === 'done'));
  });

  await step('SSE /api/chat：流中途 error 事件后结束，不发送 done', async () => {
    const { events } = await streamChat({ kb_id: 'kb_rag', question: '请测试流错误' });
    const names = events.map((e) => e.name);
    assert.ok(names.includes('meta'));
    assert.ok(names.includes('delta'));
    assert.equal(names[names.length - 1], 'error');
    assert.ok(!names.includes('done'));
    assert.match(events[events.length - 1].payload.message, /模拟的流式中断错误/);
  });

  await step('SSE /api/chat：客户端中止后连接关闭，保留已收内容', async () => {
    const controllerAbort = { stop: null };
    const result = await streamChat({ kb_id: 'kb_rag', question: '请慢速回答，什么是 RAG？' }, (name, payload, controller) => {
      if (name === 'delta' && !controllerAbort.stop) {
        controllerAbort.stop = true;
        setTimeout(() => controller.abort(), 30);
      }
    });
    assert.equal(result.aborted, true);
    assert.ok(result.events.some((e) => e.name === 'delta'));
    assert.ok(!result.events.some((e) => e.name === 'done'));
  });

  await step('设置：无密钥保存省略 api_key 保持未配置；配置后 health 为 llm', async () => {
    const initial = await json('GET', '/api/settings');
    assert.equal(initial.data.llm.api_key_set, false);
    assert.equal(initial.data.retrieval.top_k, 5);
    const put1 = await json('PUT', '/api/settings', { llm: { base_url: '', model: '', temperature: 0.4 }, retrieval: { top_k: 7, chunk_size: 800, chunk_overlap: 100, min_score: 0.2 } });
    assert.equal(put1.status, 200);
    assert.equal(put1.data.llm.api_key_set, false);
    assert.equal(put1.data.llm.temperature, 0.4);
    assert.equal(put1.data.retrieval.chunk_size, 800);
    const demoKey = 'test-' + 'key-' + '1234567890';
    const put2 = await json('PUT', '/api/settings', { llm: { base_url: 'https://api.deepseek.com/v1', api_key: demoKey, model: 'deepseek-chat' } });
    assert.equal(put2.data.llm.api_key_set, true);
    assert.ok(put2.data.llm.api_key_masked.includes('••'));
    assert.ok(!JSON.stringify(put2.data).includes(demoKey), '响应不应返回明文密钥');
    const health = await json('GET', '/api/health');
    assert.equal(health.data.llm_configured, true);
    assert.equal(health.data.mode, 'llm');
    assert.equal(health.data.model, 'deepseek-chat');
  });

  await step('设置：省略 api_key 保留已保存密钥；显式空串才清除', async () => {
    const keep = await json('PUT', '/api/settings', { llm: { model: 'deepseek-reasoner', temperature: 0.1 } });
    assert.equal(keep.data.llm.api_key_set, true);
    assert.ok(keep.data.llm.api_key_masked.length > 0);
    const put = await json('PUT', '/api/settings', { llm: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner', temperature: 0.2, api_key: '' }, retrieval: { top_k: 5, chunk_size: 600, chunk_overlap: 80, min_score: 0.12 } });
    assert.equal(put.data.llm.api_key_set, false);
    const health = await json('GET', '/api/health');
    assert.equal(health.data.llm_configured, false);
    assert.equal(health.data.mode, 'extractive');
  });

  await step('测试连接：始终 200，成功/失败结构符合契约', async () => {
    const ok = await json('POST', '/api/settings/test', { llm: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.ok, true);
    assert.ok(Array.isArray(ok.data.models));
    assert.ok(Number.isFinite(ok.data.latency_ms));
    const fail = await json('POST', '/api/settings/test', { llm: { base_url: 'https://invalid.example/v1' } });
    assert.equal(fail.status, 200);
    assert.equal(fail.data.ok, false);
    assert.ok(fail.data.message);
  });

  await step('知识库 CRUD：创建 → 重名 409 → 重命名 → 删除', async () => {
    const created = await json('POST', '/api/kbs', { name: '测试知识库', description: '冒烟测试' });
    assert.equal(created.status, 201);
    const kb = created.data.kb;
    assert.equal(kb.doc_count, 0);
    const dup = await json('POST', '/api/kbs', { name: '测试知识库' });
    assert.equal(dup.status, 409);
    assert.equal(typeof dup.data.error.message, 'string');
    const renamed = await json('PATCH', '/api/kbs/' + kb.id, { name: '测试知识库·改', description: '更新简介' });
    assert.equal(renamed.data.kb.name, '测试知识库·改');
    const removed = await json('DELETE', '/api/kbs/' + kb.id);
    assert.equal(removed.data.ok, true);
    assert.ok(removed.data.fallback_kb_id);
  });

  await step('粘贴文本 → 文档列表 → 预览详情 → 切块 → 删除', async () => {
    const created = await json('POST', '/api/kbs/kb_rag/documents/text', { title: '测试粘贴文档', content: '# 测试标题\n\n第一段内容，用于测试粘贴导入。\n\n## 小节\n\n第二段内容。' });
    assert.equal(created.status, 201);
    const doc = created.data.document;
    assert.equal(doc.source_type, 'paste');
    assert.ok(doc.chunk_count >= 2);
    const list = await json('GET', '/api/kbs/kb_rag/documents');
    assert.ok(list.data.items.some((item) => item.id === doc.id));
    const detail = await json('GET', '/api/documents/' + doc.id);
    assert.ok(detail.data.document.content.includes('第二段内容'));
    const chunks = await json('GET', '/api/documents/' + doc.id + '/chunks');
    assert.ok(chunks.data.items.every((c) => Number.isFinite(c.char_start) && Number.isFinite(c.char_end) && c.seq >= 1));
    const removed = await json('DELETE', '/api/documents/' + doc.id);
    assert.equal(removed.data.ok, true);
  });

  await step('上传成功（multipart 字段 file）与 422 失败', async () => {
    const form = new FormData();
    form.append('file', new Blob(['# 上传测试\n\n正文内容。'], { type: 'text/markdown' }), 'upload-demo.md');
    const ok = await json('POST', '/api/kbs/kb_rag/documents/upload', form);
    assert.equal(ok.status, 201);
    assert.equal(ok.data.documents.length, 1);
    assert.equal(ok.data.documents[0].filename, 'upload-demo.md');
    assert.deepEqual(ok.data.errors, []);
    const form2 = new FormData();
    form2.append('file', new Blob(['broken'], { type: 'application/pdf' }), 'corrupt-fail.pdf');
    const fail = await json('POST', '/api/kbs/kb_rag/documents/upload', form2);
    assert.equal(fail.status, 422);
    assert.ok(fail.data.error.message);
    assert.ok(Array.isArray(fail.data.error.details) && fail.data.error.details.length === 1);
  });

  await step('重建索引返回 documents / chunks 并刷新片段数', async () => {
    const before = await json('GET', '/api/kbs/kb_rag');
    const re = await json('POST', '/api/kbs/kb_rag/reindex');
    assert.equal(re.status, 200);
    assert.equal(re.data.ok, true);
    assert.ok(re.data.documents >= 3 && re.data.chunks >= re.data.documents);
    const after = await json('GET', '/api/kbs');
    const rag = after.data.items.find((kb) => kb.id === 'kb_rag');
    assert.equal(rag.chunk_count, re.data.chunks);
    assert.ok(rag.chunk_count > 0);
    assert.ok(before.status === 404 || before.status === 200);
  });

  await step('删除最后一个知识库时后端重建默认库并返回 fallback_kb_id', async () => {
    let kbs = (await json('GET', '/api/kbs')).data.items;
    for (const kb of kbs) {
      const res = await json('DELETE', '/api/kbs/' + kb.id);
      assert.equal(res.data.ok, true);
      assert.ok(res.data.fallback_kb_id, '删除 ' + kb.name + ' 后应返回 fallback_kb_id');
    }
    kbs = (await json('GET', '/api/kbs')).data.items;
    assert.equal(kbs.length, 1);
    assert.ok(kbs[0].name.includes('默认知识库'));
  });

  console.log('\n' + passed + ' mock API checks passed.');
})().catch((error) => { console.error(error); process.exit(1); });
