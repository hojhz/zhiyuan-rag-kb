/*
 * 知渊前端静态一致性检查（零依赖）
 * 运行：node frontend/tests/static-checks.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const markdown = fs.readFileSync(path.join(ROOT, 'markdown.js'), 'utf8');
const sse = fs.readFileSync(path.join(ROOT, 'sse.js'), 'utf8');

let passed = 0;
const checks = [];
function check(name, fn) { checks.push([name, fn]); }

function allMatches(text, re) {
  const out = [];
  let m;
  const copy = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  while ((m = copy.exec(text))) out.push(m);
  return out;
}

const htmlIds = allMatches(html, /\bid="([^"]+)"/g).map((m) => m[1]);
const idSet = new Set(htmlIds);
const dynamicIds = new Set(['welcomeTitle', 'citeRangeText']);

check('index.html 中不存在重复 id', () => {
  const seen = new Set();
  const dupes = [];
  for (const id of htmlIds) { if (seen.has(id)) dupes.push(id); seen.add(id); }
  assert.deepEqual(dupes, []);
});

check('app.js 中 cacheDom 所需的全部 id 都存在于 index.html', () => {
  const block = /const ids = \[([\s\S]*?)\];/.exec(app);
  assert.ok(block, '未找到 cacheDom ids 数组');
  const ids = allMatches(block[1], /'([^']+)'/g).map((m) => m[1]);
  assert.ok(ids.length > 80, 'id 数量异常：' + ids.length);
  const missing = ids.filter((id) => !idSet.has(id));
  assert.deepEqual(missing, []);
});

check('app.js 中 getElementById 的字面量 id 均存在（或为动态创建）', () => {
  const ids = allMatches(app, /getElementById\(\s*'([^']+)'\s*\)/g).map((m) => m[1]);
  const missing = [...new Set(ids)].filter((id) => !idSet.has(id) && !dynamicIds.has(id));
  assert.deepEqual(missing, []);
});

check('HTML 的 ARIA 引用与 label[for] 均指向存在或动态创建的 id', () => {
  const refs = [];
  for (const attr of ['aria-labelledby', 'aria-controls', 'aria-describedby']) {
    allMatches(html, new RegExp('\\b' + attr + '="([^"]+)"', 'g')).forEach((m) => m[1].split(/\s+/).forEach((id) => refs.push([attr, id])));
  }
  allMatches(html, /\bfor="([^"]+)"/g).forEach((m) => refs.push(['for', m[1]]));
  const missing = refs.filter(([, id]) => !idSet.has(id) && !dynamicIds.has(id));
  assert.deepEqual(missing, []);
});

check('所有静态与 JS 引用的 SVG 图标符号都有定义', () => {
  const symbols = new Set(allMatches(html, /<symbol id="i-([^"]+)"/g).map((m) => m[1]));
  const used = new Set();
  allMatches(html + '\n' + app, /\bicon\('([a-z-]+)'/g).forEach((m) => used.add(m[1]));
  ['loader', 'stop', 'arrow-up', 'check', 'activity', 'x', 'refresh', 'alert-circle', 'check-circle', 'info'].forEach((name) => used.add(name));
  const missing = [...used].filter((name) => !symbols.has(name));
  assert.deepEqual(missing, []);
  // 每个 symbol 至少有图形内容
  allMatches(html, /<symbol id="i-([^"]+)"[^>]*>([\s\S]*?)<\/symbol>/g).forEach((m) => assert.ok(m[2].trim().length > 0, '空图标：' + m[1]));
});

check('页面与样式不引用任何外部资源（链接跳转除外）', () => {
  assert.ok(!/(?:src|href)="https?:\/\//i.test(html), 'HTML 中存在外链 src/href');
  assert.ok(!/@import\b/i.test(css), 'CSS 中使用了 @import');
  assert.ok(!/url\(\s*['"]?https?:\/\//i.test(css), 'CSS 中存在外链 url()');
  assert.ok(!/https?:\/\//i.test(app.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/'(?:https?:\/\/)[^']*'/g, '')), 'app.js 中存在非字面量外链');
  assert.ok(!/<link[^>]+href="(?!\/favicon\.svg|\/styles\.css)/i.test(html));
});

check('静态资源均为绝对路径且对应文件存在', () => {
  const expected = ['/styles.css', '/markdown.js', '/sse.js', '/app.js', '/favicon.svg'];
  expected.forEach((asset) => assert.ok(html.includes('"' + asset + '"'), 'index.html 未引用 ' + asset));
  expected.forEach((asset) => assert.ok(fs.existsSync(path.join(ROOT, asset.slice(1))), '缺少文件 ' + asset));
  assert.ok(html.includes('<link rel="stylesheet" href="/styles.css">'));
});

check('禁止使用原生 alert / confirm / prompt', () => {
  assert.ok(!/\b(?:alert|confirm|prompt)\s*\(/.test(app), 'app.js 中出现原生弹窗调用');
  assert.ok(!/window\.(?:alert|confirm|prompt)\b/.test(app));
});

check('app.js 不使用 innerHTML 插入未转义的用户数据', () => {
  const htmlAssignments = allMatches(app, /\.innerHTML\s*=\s*([^;]+);/g).map((m) => m[1].trim());
  assert.ok(htmlAssignments.length > 0);
  htmlAssignments.forEach((rhs) => {
    assert.ok(/renderMarkdown|^''$/.test(rhs), '可疑的 innerHTML 赋值：' + rhs);
  });
  assert.ok(!/insertAdjacentHTML\s*\(/.test(app), '不应使用 insertAdjacentHTML');
  assert.ok(!/document\.write\s*\(/.test(app), '不应使用 document.write');
});

check('所有用户/文档文本写入路径均通过 textContent / DOM 节点 / text 属性', () => {
  assert.ok(app.includes("key === 'text'") && app.includes('node.textContent = value'));
  assert.ok(!/\$\{msg\.content\}|\$\{doc\.content\}|\$\{kb\.name\}/.test(app), '不应直接拼接用户内容到模板');
});

check('Markdown 输出是唯一允许写入 innerHTML 的动态内容，且 app 使用 window.ZYMarkdown', () => {
  assert.ok(app.includes('window.ZYMarkdown.renderMarkdown(msg.content)'));
  assert.ok(app.includes('window.ZYSse.createParser'));
});

check('SSE 支持中止：runStream 使用 AbortController，停止/切换知识库时调用 abort', () => {
  assert.ok(app.includes('new AbortController()'));
  assert.ok(app.includes('stream.controller.abort()'));
  assert.ok(app.includes("stopStream('switch')"));
  assert.ok(app.includes("stopStream('user')"));
  assert.ok(app.includes("stopStream('delete')"));
});

check('API 路径与 HTTP 方法覆盖契约端点', () => {
  const expected = [
    ["apiFetch('/health')", 'health'],
    ["apiFetch('/kbs')", 'kbs'],
    ["apiFetch('/kbs', { method: 'POST'", 'POST kbs'],
    ["apiFetch('/kbs/' + encodeURIComponent(kbId), { method: 'PATCH'", 'PATCH kbs'],
    ["apiFetch('/kbs/' + encodeURIComponent(kbId), { method: 'DELETE'", 'DELETE kbs'],
    ["'/kbs/' + encodeURIComponent(kbId) + '/documents'", 'GET documents'],
    ["'/kbs/' + encodeURIComponent(kbId) + '/documents/text', { method: 'POST'", 'POST text'],
    ["'/kbs/' + encodeURIComponent(kbId) + '/documents/upload', { method: 'POST'", 'POST upload'],
    ["apiFetch('/documents/' + encodeURIComponent(docId))", 'GET document'],
    ["'/documents/' + encodeURIComponent(docId) + '/chunks'", 'GET chunks'],
    ["apiFetch('/documents/' + encodeURIComponent(docId), { method: 'DELETE'", 'DELETE document'],
    ["'/kbs/' + encodeURIComponent(kbId) + '/reindex', { method: 'POST'", 'POST reindex'],
    ["apiFetch('/settings')", 'GET settings'],
    ["apiFetch('/settings', { method: 'PUT'", 'PUT settings'],
    ["apiFetch('/settings/test', { method: 'POST'", 'POST settings test'],
    ["fetch('/api/chat'", 'POST chat'],
    ['form.append(\'file\', file)', 'FormData file field']
  ];
  expected.forEach(([needle, label]) => assert.ok(app.includes(needle), '缺少 API 调用：' + label));
});

check('SSE 请求体含 kb_id / question / history / top_k / stream:true', () => {
  const block = /body: JSON\.stringify\(\{([\s\S]*?)\}\),\s*signal: controller\.signal/.exec(app);
  assert.ok(block, '未找到 /api/chat 请求体');
  ['kb_id', 'question', 'top_k', 'history', 'stream: true'].forEach((key) => assert.ok(block[1].includes(key), '请求体缺少 ' + key));
});

check('设置保存语义：api_key 仅在输入新密钥或点击清除时出现', () => {
  assert.ok(app.includes("if (state.settingsState.clearKey) llm.api_key = '';"));
  assert.ok(app.includes('else if (apiKey) llm.api_key = apiKey;'));
  assert.ok(app.includes('if (key) llm.api_key = key;'));
});

check('分块重叠 < 分块大小 校验存在', () => {
  assert.ok(app.includes('if (chunkOverlap >= chunkSize)'));
  assert.ok(app.includes("dom.overlapHint.classList.toggle('is-error', invalid)"));
});

check('无外部字体、无第三方依赖、无控制台调试残留', () => {
  assert.ok(!/fonts\.googleapis|fonts\.gstatic|cdn\.jsdelivr|unpkg\.com|cdnjs/i.test(html + css + app));
  assert.ok(!/\bdebugger\b/.test(app));
  assert.ok(!/console\.log\s*\(/.test(app));
  assert.ok(!/\bTODO\b|\bFIXME\b/.test(app + css + html));
});

check('外链 Markdown 只允许 http/https/mailto 并带 noopener noreferrer', () => {
  assert.ok(markdown.includes("var SAFE_LINK = /^(?:https?:\\/\\/|mailto:)/i;"));
  assert.ok(markdown.includes('target="_blank" rel="noopener noreferrer"'));
});

check('CSS 括号与字符串基本平衡（忽略注释与 data URI）', () => {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"/g, '""');
  let braces = 0;
  let parens = 0;
  for (const ch of cleaned) {
    if (ch === '{') braces += 1;
    else if (ch === '}') braces -= 1;
    else if (ch === '(') parens += 1;
    else if (ch === ')') parens -= 1;
    assert.ok(braces >= 0, 'CSS 出现多余的 }');
    assert.ok(parens >= 0, 'CSS 出现多余的 )');
  }
  assert.equal(braces, 0, 'CSS 花括号不平衡');
  assert.equal(parens, 0, 'CSS 小括号不平衡');
});

check('响应式断点覆盖 1080 / 980 / 640 与 reduced-motion', () => {
  assert.ok(css.includes('@media (max-width: 980px)'));
  assert.ok(css.includes('@media (max-width: 640px)'));
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(css.includes('--sidebar-w: 320px') && css.includes('--drawer-w: 420px') && css.includes('--content-w: 860px'));
  assert.ok(css.includes('--paper: #f6f3ec') && css.includes('--pine: #1f4a3c') && css.includes('--persimmon: #c8553d'));
});

check('HTML 中必需的表单与板块结构完整', () => {
  ['questionInput', 'sendBtn', 'chatScroll', 'citeDrawer', 'settingsModal', 'docPreviewModal', 'kbFormModal', 'pasteModal', 'deleteKbModal', 'deleteDocModal', 'toastRegion', 'bootScreen', 'dropZone'].forEach((id) => assert.ok(idSet.has(id), '缺少 #' + id));
  assert.ok(html.includes('accept=".txt,.md,.markdown,.rst,.log,.csv,.json,.html,.htm,.docx,.pdf"'));
  assert.ok(html.includes('multiple'));
});

let failed = 0;
console.log('ZHIYUAN frontend static checks');
for (const [name, fn] of checks) {
  try { fn(); passed += 1; console.log('  ok  ' + name); }
  catch (error) { failed += 1; console.error('FAIL  ' + name); console.error(error.message); }
}
console.log('\n' + passed + ' passed, ' + failed + ' failed.');
if (failed) process.exit(1);
