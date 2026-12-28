/*
 * 知渊前端 · 本地 Mock 服务（仅用于前端联调与 UI 冒烟测试，不参与生产构建）
 * 运行：node frontend/tests/mock-server.js [port]
 * 默认端口 18761，避免与真实后端 18760 冲突。
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.argv[2] || process.env.ZY_MOCK_PORT || 18761);
const FRONTEND_DIR = path.resolve(__dirname, '..');
const SAMPLES_DIR = path.resolve(__dirname, '..', '..', 'samples');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();
const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let nextId = 1;
function makeId(prefix) { nextId += 1; return prefix + '_' + Date.now().toString(36) + '_' + nextId; }

const db = {
  kbs: [],
  docs: [],
  chunks: [],
  settings: {
    llm: { base_url: '', api_key: '', api_key_set: false, api_key_masked: '', model: '', temperature: 0.2, timeout_sec: 60 },
    retrieval: { top_k: 5, chunk_size: 600, chunk_overlap: 80, min_score: 0.12 }
  },
  modeOverride: null
};
const docContents = new Map();

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return key.slice(0, 1) + '••••';
  return key.slice(0, 3) + '••••••' + key.slice(-4);
}

function refreshKbStats(kbId) {
  const kb = db.kbs.find((item) => item.id === kbId);
  if (!kb) return;
  kb.doc_count = db.docs.filter((doc) => doc.kb_id === kbId).length;
  kb.chunk_count = db.chunks.filter((chunk) => db.docs.some((doc) => doc.id === chunk.doc_id && doc.kb_id === kbId)).length;
  kb.updated_at = nowIso();
}

function refreshAllStats() { db.kbs.forEach((kb) => refreshKbStats(kb.id)); }

function createChunksForDoc(doc, content, options) {
  const opts = options || {};
  const chunkSize = Math.max(120, Number(db.settings.retrieval.chunk_size) || 600);
  const overlap = Math.min(Math.max(0, Number(db.settings.retrieval.chunk_overlap) || 0), chunkSize - 1);
  db.chunks = db.chunks.filter((chunk) => chunk.doc_id !== doc.id);
  const sections = [];
  const lines = content.split(/\r?\n/);
  let heading = doc.title;
  let buffer = [];
  let offset = 0;
  let sectionStart = 0;
  let lengthSoFar = 0;
  const flush = () => {
    const text = buffer.join('\n').trim();
    if (text) sections.push({ heading: heading, content: text, start: sectionStart });
  };
  for (const line of lines) {
    const headingMatch = /^(#{1,4})\s+(.*)$/.exec(line);
    if (headingMatch) {
      flush();
      buffer = [];
      heading = headingMatch[2].trim();
      lengthSoFar += line.length + 1;
      sectionStart = lengthSoFar;
      continue;
    }
    buffer.push(line);
    lengthSoFar += line.length + 1;
  }
  flush();
  if (!sections.length) sections.push({ heading: doc.title, content: content.trim() || '（空文档）', start: 0 });

  let seq = 0;
  for (const section of sections) {
    const text = section.content;
    const startAt = Math.max(0, section.start || 0);
    if (text.length <= chunkSize) {
      if (!opts.skipShort && seq >= (opts.limit || Infinity)) break;
      seq += 1;
      db.chunks.push({
        id: makeId('ch'), doc_id: doc.id, seq: seq, heading: section.heading,
        content: text, char_start: startAt, char_end: startAt + text.length
      });
    } else {
      let pos = 0;
      while (pos < text.length && seq < (opts.limit || Infinity)) {
        const end = Math.min(text.length, pos + chunkSize);
        seq += 1;
        db.chunks.push({
          id: makeId('ch'), doc_id: doc.id, seq: seq, heading: section.heading,
          content: text.slice(pos, end), char_start: startAt + pos, char_end: startAt + end
        });
        if (end >= text.length) break;
        pos = Math.max(pos + 1, end - overlap);
      }
    }
  }
  doc.chunk_count = db.chunks.filter((chunk) => chunk.doc_id === doc.id).length;
  doc.char_count = content.length;
  doc.status = 'ready';
  doc.error = null;
}

function addDoc(kbId, fields, options) {
  const doc = {
    id: makeId('doc'), kb_id: kbId,
    title: fields.title, filename: fields.filename || fields.title + '.txt', source_type: fields.source_type || 'upload',
    size_bytes: Buffer.byteLength(fields.content, 'utf8'), char_count: fields.content.length, chunk_count: 0,
    status: 'ready', error: null, created_at: nowIso()
  };
  db.docs.unshift(doc);
  docContents.set(doc.id, fields.content);
  createChunksForDoc(doc, fields.content, options);
  refreshKbStats(kbId);
  return doc;
}

function createDefaultKb(name) {
  const kb = {
    id: makeId('kb'), name: name || '我的知识库', description: '知渊自动创建的默认知识库',
    doc_count: 0, chunk_count: 0, created_at: nowIso(), updated_at: nowIso()
  };
  db.kbs.unshift(kb);
  return kb;
}

function seed() {
  nextId = 1;
  db.kbs = [];
  db.docs = [];
  db.chunks = [];
  docContents.clear();
  db.settings = {
    llm: { base_url: '', api_key: '', api_key_set: false, api_key_masked: '', model: '', temperature: 0.2, timeout_sec: 60 },
    retrieval: { top_k: 5, chunk_size: 600, chunk_overlap: 80, min_score: 0.12 }
  };
  db.modeOverride = null;

  const rag = { id: 'kb_rag', name: 'RAG 研究资料', description: '检索增强生成白皮书与知识库落地实践', doc_count: 0, chunk_count: 0, created_at: '2026-12-18T09:20:00+08:00', updated_at: nowIso() };
  const hr = { id: 'kb_hr', name: '人事制度', description: '休假、考勤与员工关怀制度汇编', doc_count: 0, chunk_count: 0, created_at: '2026-12-20T10:00:00+08:00', updated_at: nowIso() };
  const empty = { id: 'kb_empty', name: '空白资料库', description: '还没有内容，适合用来体验首次导入', doc_count: 0, chunk_count: 0, created_at: '2026-12-22T14:00:00+08:00', updated_at: nowIso() };
  db.kbs = [rag, hr, empty];

  const sampleFiles = ['RAG技术白皮书.md', '知渊使用指南.md', '企业知识库落地实践.md'];
  for (const file of sampleFiles) {
    const full = path.join(SAMPLES_DIR, file);
    let content = '';
    try { content = fs.readFileSync(full, 'utf8'); } catch (_error) { content = '# ' + file + '\n\n示例内容暂不可用。'; }
    const doc = addDoc('kb_rag', { title: file.replace(/\.md$/i, ''), filename: file, source_type: 'markdown', content: content });
    // 控制示例文档的片段规模，便于界面演示
    if (db.chunks.filter((chunk) => chunk.doc_id === doc.id).length > 9) {
      createChunksForDoc(doc, content, { limit: 8 });
    }
  }

  const hrContent = [
    '# 员工休假与考勤制度',
    '',
    '## 年假',
    '',
    '员工入职满一年可享受 5 天带薪年假；入职满三年可享受 7 天，满五年可享受 10 天。年假以自然年为单位计算，未休完的年假可结转至次年第一季度。',
    '',
    '## 病假与事假',
    '',
    '病假需提供二级及以上医院出具的病假证明。事假按小时申请，全年累计不超过 10 天。',
    '',
    '## 加班与调休',
    '',
    '工作日加班可申请调休，调休需在加班发生之日起 6 个月内使用。'
  ].join('\n');
  addDoc('kb_hr', { title: '员工休假与考勤制度', filename: '员工休假与考勤制度.md', source_type: 'markdown', content: hrContent });
  refreshAllStats();
}

function publicKb(kb) { return Object.assign({}, kb); }
function publicDoc(doc) {
  const copy = Object.assign({}, doc);
  delete copy.content;
  return copy;
}
function publicSettings() {
  const llm = db.settings.llm;
  return {
    llm: {
      base_url: llm.base_url, api_key_set: Boolean(llm.api_key_set), api_key_masked: llm.api_key_masked,
      model: llm.model, temperature: llm.temperature, timeout_sec: llm.timeout_sec
    },
    retrieval: Object.assign({}, db.settings.retrieval)
  };
}
function healthPayload() {
  const llm = db.settings.llm;
  const configured = Boolean(llm.api_key_set && llm.base_url && llm.model);
  const mode = db.modeOverride || (configured ? 'llm' : 'extractive');
  return { status: 'ok', version: '1.0.0', mode: mode, model: configured ? llm.model : null, llm_configured: configured };
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function sendError(res, status, code, message, details) {
  const error = { code: code, message: message };
  if (details) error.details = details;
  sendJson(res, status, { error: error });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > (limit || 25 * 1024 * 1024)) { reject(Object.assign(new Error('请求体过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buffer = await readBody(req);
  if (!buffer.length) return {};
  try { return JSON.parse(buffer.toString('utf8')); }
  catch (_error) { throw Object.assign(new Error('请求 JSON 格式无效'), { status: 400, code: 'INVALID_JSON' }); }
}

function getMultipartFilename(buffer, contentType) {
  const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'));
  const headerText = buffer.slice(0, headerEnd > 0 ? Math.min(headerEnd, 32768) : Math.min(buffer.length, 32768)).toString('utf8');
  const match = /filename="([^"]*)"/i.exec(headerText);
  return match && match[1] ? match[1] : null;
}

function mimeType(file) {
  const ext = path.extname(file).toLowerCase();
  return { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml; charset=utf-8', '.json': 'application/json; charset=utf-8' }[ext] || 'application/octet-stream';
}

const STATIC_FILES = new Set(['/index.html', '/styles.css', '/app.js', '/markdown.js', '/sse.js', '/favicon.svg']);
function serveStatic(req, res, pathname) {
  let file = pathname === '/' ? '/index.html' : pathname;
  if (!STATIC_FILES.has(file)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
  const full = path.join(FRONTEND_DIR, file);
  fs.readFile(full, (error, data) => {
    if (error) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': mimeType(file), 'Cache-Control': 'no-store', 'Content-Length': data.length });
    res.end(data);
  });
}

function findKb(kbId) { return db.kbs.find((kb) => kb.id === kbId) || null; }
function findDoc(docId) { return db.docs.find((doc) => doc.id === docId) || null; }

function pickCitations(kbId, question) {
  const docs = db.docs.filter((doc) => doc.kb_id === kbId);
  const docIds = new Set(docs.map((doc) => doc.id));
  let candidates = db.chunks.filter((chunk) => docIds.has(chunk.doc_id));
  if (!candidates.length) return [];
  const q = String(question || '');
  const keywords = [];
  if (/年假|休假|入职/.test(q)) keywords.push('年假', '入职满一年', '带薪年假');
  if (/切块|重叠|chunk/.test(q)) keywords.push('切块', '重叠', 'chunk_size');
  if (/rag|检索增强/i.test(q)) keywords.push('RAG', '检索增强', '检索');
  if (/大模型|抽取|本地|离线/.test(q)) keywords.push('抽取式', '本地', '大模型');
  if (/入职|年假/.test(q)) keywords.push('年假');
  const scored = candidates.map((chunk) => {
    const doc = docs.find((item) => item.id === chunk.doc_id);
    const haystack = (chunk.heading + ' ' + chunk.content + ' ' + (doc ? doc.title : '')).toLowerCase();
    let score = 0.48;
    keywords.forEach((keyword, index) => { if (haystack.includes(keyword.toLowerCase())) score += 0.14 - index * 0.012; });
    if (keywords.length === 0) {
      const chars = q.replace(/\s+/g, '').split('');
      const bigrams = chars.filter((ch, i) => i < chars.length - 1).map((ch, i) => ch + chars[i + 1]);
      bigrams.forEach((bg) => { if (haystack.includes(bg.toLowerCase())) score += 0.03; });
    }
    return { chunk: chunk, doc: doc, score: Math.min(0.96, score) };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.min(4, Math.max(2, Number(db.settings.retrieval.top_k) || 5))).map((item, index) => ({
    index: index + 1, chunk_id: item.chunk.id, doc_id: item.chunk.doc_id,
    doc_title: item.doc ? item.doc.title : '未命名文档', heading: item.chunk.heading, seq: item.chunk.seq,
    snippet: item.chunk.content.replace(/\s+/g, ' ').slice(0, 150),
    content: item.chunk.content, score: Number((item.score - index * 0.07).toFixed(3))
  }));
}

function composeAnswer(question, citations) {
  const q = String(question || '');
  if (citations.length === 0 || /未找到|不存在的内容|找不到/.test(q)) return '';
  const c1 = citations[0];
  const c2 = citations[1] || citations[0];
  const cite = (n) => '[' + Math.min(n, citations.length) + ']';
  if (/年假|休假|入职/.test(q)) {
    return '根据《' + c1.doc_title + '》中的规定，**入职满一年可享受 5 天带薪年假** ' + cite(1) + '。\n\n- 入职满三年：7 天\n- 入职满五年：10 天 ' + cite(1) + '\n\n年假以自然年为单位计算，未休完的部分可以结转至次年第一季度 ' + cite(2) + '。\n\n> 具体执行口径建议以所在部门最新发布的人事制度为准。';
  }
  if (/切块|重叠|chunk/.test(q)) {
    return '切块的目标是让每个片段**既语义完整、又足够聚焦** ' + cite(1) + '。\n\n1. 分块大小建议控制在 **400 – 1000 字符**，默认可以从 600 字符开始尝试。\n2. 分块重叠建议设置为分块大小的 **10% – 20%**，默认 80 字符即可 ' + cite(2) + '。\n3. 调整分块参数后，已有文档需要在知识库菜单中执行「重建索引」才会生效。\n\n> 没有一组参数放之四海而皆准：先用真实问题做一轮评估，再根据召回效果微调。';
  }
  if (/未配置大模型|抽取|本地|离线/.test(q)) {
    return '**未配置大模型时也能正常使用。**\n\n知渊会采用本地抽取式回答：根据问题相关度从命中的片段中挑选关键句子，并用 ' + cite(1) + ' 这样的编号标出出处 ' + cite(2) + '。\n\n- 导入、切块、检索与回答全部在本机完成，不需要联网；\n- 句子主要来自原文摘录，适合核对事实；\n- 配置 OpenAI 兼容模型后，可获得更连贯的归纳式回答。\n\n```js\n// 在代码块里，引用编号不会被转换：\nconst mode = "extractive"; // 本地抽取模式 ' + cite(1) + '\n```';
  }
  if (/rag|检索增强/i.test(q)) {
    return '**RAG（Retrieval-Augmented Generation，检索增强生成）** 的核心思路很朴素：回答之前，先去资料库里查 ' + cite(1) + '。\n\n系统通常按以下步骤工作：\n\n1. **检索**：从知识库中找出与问题最相关的若干片段 ' + cite(1) + '；\n2. **归纳**：把片段作为参考资料，组织成连贯的回答 ' + cite(2) + '；\n3. **溯源**：为关键结论标注引用编号，点击编号即可核对原文 ' + cite(2) + '。\n\n| 环节 | 作用 |\n| --- | --- |\n| 切块 | 把长文档拆成语义完整的片段 |\n| 检索 | 按相关度召回片段 |\n| 生成 | 依据片段归纳并标注出处 |\n\n> 未配置大模型时，知渊会改用本地抽取式回答；配置模型后则会得到更连贯的归纳结果。\n\n```js\nconst answer = retrieved.map((chunk) => chunk.content); // [1] 代码块内不转换\nconsole.log(answer);\n```\n\n延伸阅读：[RAG 说明示例](https://example.com/rag)。';
  }
  if (/这个知识库能做什么|怎样导入|第一份资料/.test(q)) {
    return '这个知识库目前还没有文档。你可以先**上传文件**或**粘贴文本**，知渊会把资料解析、切块并建立索引，然后你就可以用自然语言提问，并在回答下方点击引用核对原文。\n\n上传成功后，可以试着问：\n\n- 这份资料主要讲了什么？\n- 文中有哪些关键数字或规定？\n- 能帮我梳理一份要点清单吗？';
  }
  const excerpt = c1.snippet || c1.content || '';
  return '根据知识库中检索到的内容，可以从 **' + c1.doc_title + '** 的「' + (c1.heading || '正文') + '」一节找到相关线索 ' + cite(1) + '。\n\n' + (excerpt ? '> ' + excerpt.replace(/\n/g, ' ') + '\n\n' : '') + '结合「' + (c2.heading || c2.doc_title) + '」中的表述 ' + cite(2) + '，这个问题可以从资料中归纳出以上要点。\n\n如需更完整的上下文，可以点击下方引用卡片查看原文片段。';
}

async function writeSlow(res, text, sliceBytes, delayMs, isClosed) {
  const buffer = Buffer.from(text, 'utf8');
  for (let i = 0; i < buffer.length; i += sliceBytes) {
    if (isClosed()) return false;
    res.write(buffer.slice(i, i + sliceBytes));
    if (delayMs > 0) await sleep(delayMs);
  }
  return true;
}

async function handleChat(req, res) {
  let body;
  try { body = await readJson(req); } catch (error) { sendError(res, error.status || 400, error.code || 'INVALID_JSON', error.message); return; }
  const kb = findKb(body.kb_id);
  if (!kb) { sendError(res, 404, 'KB_NOT_FOUND', '知识库不存在或已被删除'); return; }
  const question = String(body.question || '').trim();
  if (!question) { sendError(res, 400, 'EMPTY_QUESTION', '问题不能为空'); return; }
  const topK = Math.max(1, Math.min(10, Number(body.top_k) || Number(db.settings.retrieval.top_k) || 5));
  let citations = pickCitations(kb.id, question).slice(0, topK);
  const noResult = citations.length === 0 || /未找到|不存在的内容|找不到/.test(question);
  if (noResult) citations = [];
  let answer = composeAnswer(question, citations);
  if (noResult) answer = '未在知识库中找到足够相关的内容。\n\n可以尝试换一种更贴近原文的问法，或先向知识库导入相关资料。';
  if (!noResult && !answer) answer = '已根据检索到的片段整理回答 ' + (citations[0] ? '[1]' : '') + '。';

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  let closed = false;
  res.on('close', () => { closed = true; });
  const started = Date.now();
  const health = healthPayload();
  const meta = {
    mode: health.mode, model: health.model, no_result: noResult,
    citations: citations.map((item) => ({
      index: item.index, chunk_id: item.chunk_id, doc_id: item.doc_id, doc_title: item.doc_title,
      heading: item.heading, seq: item.seq, snippet: item.snippet, content: item.content, score: item.score
    }))
  };
  const emit = (name, payload, options) => {
    const opts = options || {};
    const event = { name: name, payload: payload };
    let text;
    if (opts.multilineData) {
      // 按格式化的 JSON 逐行加 data: 前缀（仅在字符串外的换行处拆分，拼接后仍是合法 JSON）。
      const json = JSON.stringify(payload, null, 2);
      text = 'event: ' + name + '\r\n' + json.split('\n').map((line) => 'data: ' + line).join('\r\n') + '\r\n\r\n';
    } else {
      text = 'event: ' + name + '\ndata: ' + JSON.stringify(payload) + '\n\n';
    }
    return text;
  };
  try {
    const slow = /慢速|长回答/.test(question);
    const failMid = /测试流错误|模拟错误/.test(question);
    await sleep(slow ? 250 : 90);
    if (closed) return;
    let payload = ': keep-alive\n\n' + emit('meta', meta, { multilineData: true });
    if (!(await writeSlow(res, payload, slow ? 96 : 13, slow ? 3 : 2, () => closed))) return;

    const chunks = [];
    if (answer) {
      const pieces = [];
      let rest = answer;
      while (rest.length) {
        const size = 4 + Math.floor(Math.random() * 7);
        pieces.push(rest.slice(0, size));
        rest = rest.slice(size);
      }
      for (const piece of pieces) chunks.push({ text: piece });
    }
    for (let i = 0; i < chunks.length; i += 1) {
      if (closed) return;
      const useMultiline = i === 1;
      const eventText = emit('delta', chunks[i], { multilineData: useMultiline });
      if (!(await writeSlow(res, eventText, slow ? 5 : 17, slow ? 75 : 14, () => closed))) return;
      if (failMid && i === 2) {
        const errorEvent = emit('error', { message: '模拟的流式中断错误' });
        await writeSlow(res, errorEvent, 32, 2, () => closed);
        res.end();
        return;
      }
    }
    if (closed) return;
    const done = emit('done', { elapsed_ms: Math.max(1, Date.now() - started) });
    await writeSlow(res, done, 64, 1, () => closed);
    res.end();
  } catch (_error) {
    try { if (!closed) res.end(); } catch (_e) { /* ignore */ }
  }
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const pathname = url.pathname;
  const segments = pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));

  if (method === 'GET' && pathname === '/api/health') { sendJson(res, 200, healthPayload()); return; }
  if (method === 'GET' && pathname === '/api/kbs') { refreshAllStats(); sendJson(res, 200, { items: db.kbs.map(publicKb) }); return; }
  if (method === 'POST' && pathname === '/api/kbs') {
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    const description = String(body.description || '').trim();
    if (!name) { sendError(res, 400, 'VALIDATION_ERROR', '知识库名称不能为空'); return; }
    if (name.length > 60) { sendError(res, 400, 'VALIDATION_ERROR', '知识库名称不能超过 60 个字'); return; }
    if (db.kbs.some((kb) => kb.name === name)) { sendError(res, 409, 'KB_NAME_CONFLICT', '已存在同名知识库「' + name + '」，请换一个名称'); return; }
    const kb = { id: makeId('kb'), name: name, description: description, doc_count: 0, chunk_count: 0, created_at: nowIso(), updated_at: nowIso() };
    db.kbs.push(kb);
    sendJson(res, 201, { kb: publicKb(kb) });
    return;
  }

  // /api/kbs/{kb_id}...
  if (segments[0] === 'api' && segments[1] === 'kbs' && segments[2]) {
    const kbId = segments[2];
    const kb = findKb(kbId);
    if (segments.length === 3) {
      if (!kb) { sendError(res, 404, 'KB_NOT_FOUND', '知识库不存在或已被删除'); return; }
      if (method === 'PATCH') {
        const body = await readJson(req);
        if (body.name !== undefined) {
          const name = String(body.name).trim();
          if (!name) { sendError(res, 400, 'VALIDATION_ERROR', '知识库名称不能为空'); return; }
          if (db.kbs.some((item) => item.id !== kbId && item.name === name)) { sendError(res, 409, 'KB_NAME_CONFLICT', '已存在同名知识库「' + name + '」，请换一个名称'); return; }
          kb.name = name;
        }
        if (body.description !== undefined) kb.description = String(body.description);
        kb.updated_at = nowIso();
        sendJson(res, 200, { kb: publicKb(kb) });
        return;
      }
      if (method === 'DELETE') {
        const docIds = new Set(db.docs.filter((doc) => doc.kb_id === kbId).map((doc) => doc.id));
        docIds.forEach((id) => docContents.delete(id));
        db.docs = db.docs.filter((doc) => doc.kb_id !== kbId);
        db.chunks = db.chunks.filter((chunk) => !docIds.has(chunk.doc_id));
        db.kbs = db.kbs.filter((item) => item.id !== kbId);
        if (!db.kbs.length) createDefaultKb('默认知识库');
        sendJson(res, 200, { ok: true, fallback_kb_id: db.kbs[0].id });
        return;
      }
    }
    if (!kb) { sendError(res, 404, 'KB_NOT_FOUND', '知识库不存在或已被删除'); return; }
    if (segments.length === 4 && segments[3] === 'documents' && method === 'GET') {
      const items = db.docs.filter((doc) => doc.kb_id === kbId).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).map(publicDoc);
      sendJson(res, 200, { items: items });
      return;
    }
    if (segments.length === 5 && segments[3] === 'documents' && segments[4] === 'text' && method === 'POST') {
      const body = await readJson(req);
      const title = String(body.title || '').trim();
      const content = String(body.content || '');
      if (!title) { sendError(res, 400, 'VALIDATION_ERROR', '标题不能为空'); return; }
      if (title.length > 120) { sendError(res, 400, 'VALIDATION_ERROR', '标题不能超过 120 个字'); return; }
      if (!content.trim()) { sendError(res, 400, 'VALIDATION_ERROR', '正文不能为空'); return; }
      const doc = addDoc(kbId, { title: title, filename: title + '.paste', source_type: 'paste', content: content });
      sendJson(res, 201, { document: publicDoc(doc) });
      return;
    }
    if (segments.length === 5 && segments[3] === 'documents' && segments[4] === 'upload' && method === 'POST') {
      const buffer = await readBody(req, 24 * 1024 * 1024);
      const filename = getMultipartFilename(buffer, req.headers['content-type'] || '') || '未命名文件.txt';
      await sleep(420);
      if (/fail|corrupt|error/i.test(filename)) {
        sendError(res, 422, 'DOCUMENT_PARSE_FAILED', '文件解析失败，未能导入「' + filename + '」', [{ filename: filename, message: '示例错误：文件已损坏或内容无法解析' }]);
        return;
      }
      const dot = filename.lastIndexOf('.');
      const ext = dot > 0 ? filename.slice(dot + 1).toLowerCase() : 'txt';
      const title = dot > 0 ? filename.slice(0, dot) : filename;
      const content = '# ' + title + '\n\n## 导入内容\n\n这是通过上传导入的示例文档「' + filename + '」。\n\n知渊会把文档解析、切块并建立索引，提问时即可检索到这里的内容。\n\n- 文件类型：' + ext + '\n- 上传时间：' + nowIso() + '\n- 说明：此内容由前端 Mock 服务生成，仅用于联调与界面演示。';
      const doc = addDoc(kbId, { title: title, filename: filename, source_type: ext === 'md' ? 'markdown' : ext, content: content });
      const errors = /warn/i.test(filename) ? [{ filename: filename, message: '示例警告：部分格式未识别，已尽量导入' }] : [];
      sendJson(res, 201, { documents: [publicDoc(doc)], errors: errors });
      return;
    }
    if (segments.length === 4 && segments[3] === 'reindex' && method === 'POST') {
      await sleep(800);
      let documents = 0;
      for (const doc of db.docs.filter((item) => item.kb_id === kbId)) {
        const old = doc;
        const seedContent = '# ' + old.title + '\n\n## 重建后的片段\n\n这是重新切块后的示例文本，用于演示索引重建。当前分块大小：' + db.settings.retrieval.chunk_size + ' 字符，重叠：' + db.settings.retrieval.chunk_overlap + ' 字符。\n\n重建后的片段已按最新参数写入索引，原始文档内容在此 Mock 中被简化，仅用于界面联调。';
        createChunksForDoc(old, seedContent);
        documents += 1;
      }
      refreshKbStats(kbId);
      sendJson(res, 200, { ok: true, documents: documents, chunks: kb.chunk_count });
      return;
    }
  }

  if (segments[0] === 'api' && segments[1] === 'documents' && segments[2]) {
    const doc = findDoc(segments[2]);
    if (!doc) { sendError(res, 404, 'DOCUMENT_NOT_FOUND', '文档不存在或已被删除'); return; }
    if (segments.length === 3 && method === 'GET') {
      const stored = docContents.has(doc.id) ? docContents.get(doc.id) : null;
      let content = stored;
      if (content == null) {
        const sampleFile = path.join(SAMPLES_DIR, doc.filename || '');
        if (doc.filename && fs.existsSync(sampleFile)) content = fs.readFileSync(sampleFile, 'utf8');
        else content = db.chunks.filter((chunk) => chunk.doc_id === doc.id).map((chunk) => chunk.content).join('\n\n');
      }
      const full = Object.assign({}, doc, { content: content });
      sendJson(res, 200, { document: full });
      return;
    }
    if (segments.length === 4 && segments[3] === 'chunks' && method === 'GET') {
      const items = db.chunks.filter((chunk) => chunk.doc_id === doc.id).sort((a, b) => a.seq - b.seq);
      sendJson(res, 200, { items: items });
      return;
    }
    if (segments.length === 3 && method === 'DELETE') {
      docContents.delete(doc.id);
      db.docs = db.docs.filter((item) => item.id !== doc.id);
      db.chunks = db.chunks.filter((chunk) => chunk.doc_id !== doc.id);
      refreshKbStats(doc.kb_id);
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  if (method === 'GET' && pathname === '/api/settings') { sendJson(res, 200, publicSettings()); return; }
  if (method === 'PUT' && pathname === '/api/settings') {
    const body = await readJson(req);
    if (body.llm && typeof body.llm === 'object') {
      const llm = body.llm;
      if (llm.base_url !== undefined) db.settings.llm.base_url = String(llm.base_url).trim();
      if (llm.model !== undefined) db.settings.llm.model = String(llm.model).trim();
      if (llm.temperature !== undefined) {
        const t = Number(llm.temperature);
        if (Number.isFinite(t) && t >= 0 && t <= 2) db.settings.llm.temperature = t;
      }
      if (Object.prototype.hasOwnProperty.call(llm, 'api_key')) {
        const key = String(llm.api_key || '').trim();
        if (key === '') { db.settings.llm.api_key = ''; db.settings.llm.api_key_set = false; db.settings.llm.api_key_masked = ''; }
        else { db.settings.llm.api_key = key; db.settings.llm.api_key_set = true; db.settings.llm.api_key_masked = maskKey(key); }
      }
    }
    if (body.retrieval && typeof body.retrieval === 'object') {
      const r = body.retrieval;
      if (r.top_k !== undefined) db.settings.retrieval.top_k = Math.min(10, Math.max(1, Math.round(Number(r.top_k) || 5)));
      if (r.chunk_size !== undefined) db.settings.retrieval.chunk_size = Math.min(2000, Math.max(200, Math.round(Number(r.chunk_size) || 600)));
      if (r.chunk_overlap !== undefined) db.settings.retrieval.chunk_overlap = Math.min(500, Math.max(0, Math.round(Number(r.chunk_overlap) || 0)));
      if (r.min_score !== undefined) db.settings.retrieval.min_score = Math.min(1, Math.max(0, Number(r.min_score) || 0));
      if (db.settings.retrieval.chunk_overlap >= db.settings.retrieval.chunk_size) { sendError(res, 400, 'VALIDATION_ERROR', '分块重叠必须小于分块大小'); return; }
    }
    sendJson(res, 200, publicSettings());
    return;
  }
  if (method === 'POST' && pathname === '/api/settings/test') {
    const body = await readJson(req);
    const llm = body.llm && typeof body.llm === 'object' ? body.llm : {};
    const baseUrl = llm.base_url !== undefined ? String(llm.base_url).trim() : db.settings.llm.base_url;
    const model = llm.model !== undefined ? String(llm.model).trim() : db.settings.llm.model;
    await sleep(320);
    if (!baseUrl) { sendJson(res, 200, { ok: false, message: '尚未配置 API Base URL', latency_ms: 0 }); return; }
    if (!/^https?:\/\//i.test(baseUrl)) { sendJson(res, 200, { ok: false, message: 'API Base URL 需以 http:// 或 https:// 开头', latency_ms: 0 }); return; }
    if (/invalid|unreachable|fail/i.test(baseUrl)) { sendJson(res, 200, { ok: false, message: '连接模型服务失败：无法访问该地址', latency_ms: 320 }); return; }
    sendJson(res, 200, { ok: true, message: '连接成功' + (model ? '，模型 ' + model + ' 可用' : ''), latency_ms: 86, models: ['deepseek-chat', 'deepseek-reasoner'] });
    return;
  }
  if (method === 'POST' && pathname === '/api/search') {
    const body = await readJson(req);
    const kb = findKb(body.kb_id);
    if (!kb) { sendError(res, 404, 'KB_NOT_FOUND', '知识库不存在或已被删除'); return; }
    const results = pickCitations(kb.id, body.query).map((item) => ({
      chunk_id: item.chunk_id, doc_id: item.doc_id, doc_title: item.doc_title, heading: item.heading,
      seq: item.seq, content: item.content, snippet: item.snippet, score: item.score
    }));
    sendJson(res, 200, { query: String(body.query || ''), took_ms: 4, results: results });
    return;
  }
  if (method === 'POST' && pathname === '/api/chat') { await handleChat(req, res); return; }

  sendError(res, 404, 'NOT_FOUND', '接口不存在：' + method + ' ' + pathname);
}

function registerContentForSeed() {
  for (const doc of db.docs) {
    if (doc.kb_id === 'kb_rag') {
      const full = path.join(SAMPLES_DIR, doc.filename || '');
      if (fs.existsSync(full)) docContents.set(doc.id, fs.readFileSync(full, 'utf8'));
    }
  }
}

seed();
registerContentForSeed();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1:' + PORT);
    if (url.pathname.startsWith('/api/')) { await handleApi(req, res, url); return; }
    if (url.pathname === '/__test/reset' && req.method === 'POST') {
      seed(); registerContentForSeed();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') { serveStatic(req, res, url.pathname); return; }
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
  } catch (error) {
    if (res.headersSent) { try { res.end(); } catch (_e) { /* ignore */ } return; }
    const status = error && error.status ? error.status : 500;
    const message = error && error.message ? error.message : 'Mock 服务内部错误';
    sendError(res, status, error && error.code ? error.code : 'MOCK_SERVER_ERROR', message);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('MOCK_READY http://127.0.0.1:' + PORT);
});

process.on('uncaughtException', (error) => { console.error('[mock] uncaught:', error); });
process.on('unhandledRejection', (error) => { console.error('[mock] unhandled:', error); });
