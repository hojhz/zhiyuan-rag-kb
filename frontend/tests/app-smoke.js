/*
 * 知渊前端 · 无浏览器业务冒烟测试（真实 app.js + 真实 Mock HTTP API + 极简 DOM 垫片）
 * 运行前：node frontend/tests/mock-server.js 18761
 * 运行：  node frontend/tests/app-smoke.js
 * 说明： 仅验证业务逻辑与 DOM 状态，不验证 CSS 布局和真实浏览器渲染。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { createDom, DomEvent } = require('./dom-shim.js');

const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.ZY_MOCK_URL || 'http://127.0.0.1:18761';
const realFetch = globalThis.fetch.bind(globalThis);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

process.on('unhandledRejection', (error) => {
  console.error('UNHANDLED REJECTION:', error);
  process.exitCode = 1;
});

let passed = 0;
let currentApp = null;
async function step(name, fn) {
  try {
    await fn();
    if (currentApp) {
      const extra = currentApp.win.__errors.concat(currentApp.errors);
      assert.deepEqual(extra, [], '页面出现未捕获错误：' + extra.join('\n'));
    }
    passed += 1;
    console.log('  ok  ' + name);
  } catch (error) {
    console.error('FAIL  ' + name);
    if (currentApp) {
      console.error('  page errors:', currentApp.win.__errors, currentApp.errors);
      try {
        const state = currentApp.eval("JSON.stringify({ready: document.getElementById('app').dataset.ready, kb: document.getElementById('chatKbName').textContent, msgs: document.querySelectorAll('.message').length, modal: document.querySelector('.modal-layer:not([hidden])') ? document.querySelector('.modal-layer:not([hidden])').id : null})");
        console.error('  page state:', state);
        console.error('  chat html:', currentApp.doc.getElementById('chatContent').innerHTML.slice(0, 1400));
        try {
          const last = lastAssistant(currentApp.doc);
          console.error('  last-assistant tail:', last ? last.innerHTML.slice(-1200) : 'none');
          console.error('  actions query:', last ? String(Boolean(last.querySelector('.msg-actions'))) : 'none', 'main classes:', last && last.querySelector('.assistant-main') ? last.querySelector('.assistant-main').children.map((n) => n.className) : 'none');
        } catch (inspectError) { console.error('  inspect failed', inspectError); }
        console.error('  controls:', currentApp.doc.getElementById('openSettingsBtn').disabled, currentApp.doc.getElementById('kbMoreBtn').disabled, currentApp.doc.getElementById('kbMoreBtn').getAttribute('aria-expanded'), 'settings layer hidden:', currentApp.doc.getElementById('settingsModal').hidden);
        console.error('  chat requests:', JSON.stringify(currentApp.chatRequests));
        console.error('  warns:', currentApp.warns);
      } catch (diagError) { console.error('  diagnostics failed:', diagError); }
    }
    console.error(error);
    process.exit(1);
  }
}

async function resetMock() {
  const res = await realFetch(BASE + '/__test/reset', { method: 'POST' });
  assert.equal(res.status, 200);
}
async function mockJson(method, route, body) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await realFetch(BASE + route, init);
  return { status: res.status, data: await res.json() };
}
async function waitFor(predicate, timeoutMs, label) {
  const limit = timeoutMs || 8000;
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < limit) {
    try { if (await predicate()) return; }
    catch (error) { lastError = error; }
    await sleep(25);
  }
  throw new Error('waitFor timeout: ' + (label || predicate.toString()) + (lastError ? ' / ' + lastError.message : ''));
}

async function createApp(options) {
  const opts = options || {};
  if (opts.reset !== false) await resetMock();
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const env = createDom({ html: html, width: opts.width || 1440, height: opts.height || 920, url: BASE + '/' });
  const win = env.window;
  const doc = env.document;
  const errors = [];
  const warns = [];
  const app = {
    win: win, doc: doc, ctx: null, errors: errors, warns: warns,
    requests: [], chatRequests: [], offline: Boolean(opts.offline)
  };
  const ctx = {
    window: win, document: doc, navigator: win.navigator,
    console: { log() {}, info() {}, debug() {}, warn: (...args) => warns.push(args.join(' ')), error: (...args) => errors.push(args.join(' ')) },
    setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval,
    AbortController: globalThis.AbortController, TextDecoder: globalThis.TextDecoder, FormData: globalThis.FormData,
    Blob: globalThis.Blob, File: win.File, URL: URL, encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent,
    Node: env.NodeClass || require('./dom-shim.js').Node || win.Node,
    Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, DocumentFragment: win.DocumentFragment, Text: win.Text,
    Event: DomEvent, KeyboardEvent: DomEvent, MouseEvent: DomEvent,
    innerWidth: win.innerWidth, innerHeight: win.innerHeight, isSecureContext: true,
    getComputedStyle: win.getComputedStyle, matchMedia: win.matchMedia,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    localStorage: win.localStorage
  };
  app.ctx = ctx;
  ctx.fetch = async (url, init) => {
    const target = String(url);
    const method = (init && init.method) || 'GET';
    const apiPath = target.startsWith(BASE) ? target.slice(BASE.length) : target;
    if (apiPath.startsWith('/api/') && app.offline) throw new TypeError('Failed to fetch (simulated offline)');
    let body = null;
    if (init && typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch (_error) { body = init.body; } }
    if (method !== 'GET') app.requests.push({ method: method, path: apiPath, body: body });
    if (apiPath === '/api/chat') app.chatRequests.push(body);
    return realFetch(/^https?:/i.test(target) ? target : BASE + target, init);
  };
  win.fetch = ctx.fetch;
  ctx.AbortSignal = globalThis.AbortSignal;
  vm.createContext(ctx);
  for (const file of ['markdown.js', 'sse.js', 'app.js']) {
    const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
    new vm.Script(code, { filename: file }).runInContext(ctx);
  }
  const appEl = doc.getElementById('app');
  await waitFor(() => appEl.dataset.ready === 'true', opts.offline ? 4000 : 9000, 'app ready');
  await sleep(620);
  app.eval = (code) => vm.runInContext(code, ctx);
  app.doc = doc;
  return app;
}

function typeInto(el, value, eventName) {
  el.focus();
  el.value = value;
  el.dispatchEvent(new DomEvent(eventName || 'input', { bubbles: true }));
}
function pressDocumentKey(app, key, extra) {
  const target = app.doc.activeElement || app.doc;
  target.dispatchEvent(new DomEvent('keydown', Object.assign({ key: key, bubbles: true, cancelable: true }, extra || {})));
}
function toastTexts(doc) {
  return doc.querySelectorAll('.toast-message').map((node) => node.textContent);
}
function lastAssistant(doc) {
  const list = doc.querySelectorAll('.message--assistant');
  return list[list.length - 1] || null;
}
function byText(nodes, selector, text) {
  return nodes.find((node) => node.querySelector(selector) && node.querySelector(selector).textContent === text) || null;
}

(async () => {
  console.log('ZHIYUAN app business smoke (DOM shim + real mock HTTP API)');
  await resetMock();

  // ── A. 桌面端首屏与文档列表 ─────────────────────────────
  let app = await createApp({ reset: false, width: 1440, height: 920 });
  currentApp = app;

  await step('首屏加载：当前知识库、统计、文档列表、本地模式、Top K 与示例问法', async () => {
    const { doc } = app;
    assert.equal(doc.getElementById('kbPickerName').textContent, 'RAG 研究资料');
    assert.equal(doc.getElementById('chatKbName').textContent, 'RAG 研究资料');
    assert.match(doc.getElementById('chatKbStats').textContent, /3 篇文档 · \d+ 个片段/);
    assert.equal(doc.querySelectorAll('#docList .doc-item').length, 3);
    assert.equal(doc.getElementById('modeText').textContent, '本地检索模式');
    assert.ok(doc.getElementById('modeDot').classList.contains('is-local'));
    assert.equal(doc.getElementById('topKTag').textContent, 'Top K · 5');
    assert.ok(doc.querySelector('.welcome'), '应显示欢迎态');
    assert.equal(doc.querySelectorAll('.prompt-card').length, 4);
    assert.equal(doc.querySelector('.prompt-card .prompt-text').textContent, '什么是 RAG？');
    assert.equal(doc.getElementById('bootScreen').hidden, true);
    assert.equal(doc.getElementById('questionInput').disabled, false);
    assert.equal(doc.getElementById('sendBtn').disabled, true);
    assert.equal(doc.getElementById('app').dataset.ready, 'true');
  });

  await step('文档条目字段：类型徽标、片段/字数、删除按钮与标题', async () => {
    const items = app.doc.querySelectorAll('#docList .doc-item');
    assert.ok(items.every((item) => item.querySelector('.doc-main') && item.querySelector('.doc-delete')));
    assert.ok(items.some((item) => /个片段 · .* 字/.test(item.querySelector('.doc-meta').textContent)));
    assert.ok(items.every((item) => item.querySelector('.doc-type').textContent === 'MD'));
    assert.equal(app.doc.getElementById('docCount').textContent, '3');
  });

  // ── B. 问答、引用、预览、复制、重新生成、停止 ────────────
  await step('点击示例问法发起流式问答：渲染 Markdown、引用角标与来源卡片', async () => {
    const { doc } = app;
    doc.querySelector('.prompt-card').click();
    await waitFor(() => doc.querySelectorAll('.message--user').length === 1 && lastAssistant(doc) && lastAssistant(doc).querySelector('.msg-actions'), 9000, 'first answer done');
    assert.equal(doc.querySelector('.message--user .user-bubble').textContent, '什么是 RAG？');
    assert.equal(doc.querySelectorAll('.message--assistant').length, 1);
    const assistant = lastAssistant(doc);
    assert.equal(assistant.querySelector('.assistant-name').textContent, '知渊');
    assert.equal(assistant.querySelector('.assistant-badge').textContent, '本地摘录');
    assert.ok(assistant.querySelector('.assistant-badge').classList.contains('assistant-badge--extractive'));
    const body = assistant.querySelector('.md-body');
    assert.ok(body.querySelector('strong'), '应渲染粗体');
    assert.ok(body.querySelector('ol li'), '应渲染有序列表');
    assert.ok(body.querySelector('blockquote'), '应渲染引用块');
    assert.ok(body.querySelector('table'), '应渲染表格');
    assert.ok(body.querySelector('.md-code pre code'), '应渲染围栏代码块');
    assert.ok(body.querySelector('.md-code').textContent.includes('[1]'), '代码块应保留 [1] 字面');
    assert.equal(body.querySelectorAll('.md-code .cite-ref').length, 0, '代码块内 [1] 不应转引用');
    assert.ok(body.querySelectorAll('.cite-ref').length >= 4, '正文引用角标应转换');
    assert.ok(body.querySelector('.cite-ref').tagName === 'BUTTON');
    const link = body.querySelector('a');
    assert.ok(link && link.getAttribute('href') === 'https://example.com/rag');
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    const cards = assistant.querySelectorAll('.citation-card');
    assert.ok(cards.length >= 2, '应展示引用卡片');
    assert.ok(cards[0].querySelector('.citation-num').textContent === '1');
    assert.ok(cards[0].querySelector('.citation-title').textContent.length > 0);
    assert.match(cards[0].querySelector('.citation-score').textContent, /相关度 \d+%/);
    assert.ok(assistant.querySelector('.assistant-elapsed').textContent.length > 0);
    assert.equal(assistant.querySelector('.typing-caret'), null);
    assert.equal(doc.querySelectorAll('.typing-caret').length, 0);
    assert.equal(doc.getElementById('sendBtn').classList.contains('is-stop'), false);
    assert.equal(doc.getElementById('questionInput').value, '');
    assert.equal(app.chatRequests.length, 1);
    assert.deepEqual(app.chatRequests[0].history, []);
    assert.equal(app.chatRequests[0].kb_id, 'kb_rag');
    assert.equal(typeof app.chatRequests[0].top_k, 'number');
    assert.equal(app.chatRequests[0].stream, true);
  });

  await step('点击正文引用角标打开引用抽屉：内容、相关度、字符范围与焦点', async () => {
    const { doc } = app;
    const ref = doc.querySelector('.message--assistant .md-body .cite-ref');
    ref.focus();
    ref.click();
    await waitFor(() => doc.getElementById('citeDrawer').hidden === false, 2000, 'drawer open');
    assert.equal(doc.getElementById('citeIndexBadge').textContent, '[1]');
    assert.equal(doc.getElementById('citeOverlay').hidden, false);
    assert.ok(doc.getElementById('citeBody').querySelector('.cite-doc-title').textContent.length > 0);
    assert.ok(doc.getElementById('citeBody').querySelector('.cite-heading-line').textContent.trim().length > 0);
    assert.ok(doc.getElementById('citeBody').querySelector('.cite-quote').textContent.length > 20);
    assert.ok(doc.getElementById('citeBody').querySelector('.cite-score-fill').style.width.endsWith('%'));
    assert.equal(doc.getElementById('citeCopyBtn').disabled, false);
    assert.equal(doc.getElementById('citeViewDocBtn').disabled, false);
    assert.equal(doc.body.style.overflow, 'hidden');
    await waitFor(() => /^字符范围 \d+ – \d+$/.test(doc.getElementById('citeRangeText').textContent), 2500, 'range loaded');
    await waitFor(() => doc.activeElement === doc.getElementById('citeCloseBtn'), 1500, 'focus drawer close');
  });

  await step('复制片段、Esc 关闭并恢复焦点', async () => {
    const { doc, win } = app;
    doc.getElementById('citeCopyBtn').click();
    await waitFor(() => Boolean(win.__clipboard) && win.__clipboard.length > 20, 1500, 'clipboard snippet');
    await waitFor(() => toastTexts(doc).some((text) => text.includes('片段已复制')), 1500, 'snippet copied toast');
    const ref = doc.querySelector('.message--assistant .md-body .cite-ref');
    pressDocumentKey(app, 'Escape');
    assert.equal(doc.getElementById('citeDrawer').hidden, true);
    assert.equal(doc.getElementById('citeOverlay').hidden, true);
    assert.equal(doc.body.style.overflow, '');
    await waitFor(() => doc.activeElement === ref, 1200, 'focus restored to cite ref');
  });

  await step('无对应来源的引用编号点击无操作、不报错', async () => {
    const { doc } = app;
    const body = lastAssistant(doc).querySelector('.md-body');
    const fake = doc.createElement('button');
    fake.className = 'cite-ref';
    fake.setAttribute('data-cite', '99');
    fake.type = 'button';
    fake.textContent = '99';
    body.appendChild(fake);
    fake.click();
    await sleep(30);
    assert.equal(doc.getElementById('citeDrawer').hidden, true);
    fake.remove();
  });

  await step('从引用卡片打开抽屉 → 查看文档全文 → 切换切块 → Esc 关闭', async () => {
    const { doc } = app;
    const card = lastAssistant(doc).querySelector('.citation-card');
    card.focus();
    card.click();
    await waitFor(() => doc.getElementById('citeDrawer').hidden === false, 2000, 'drawer reopen');
    const expectedDocTitle = doc.getElementById('citeBody').querySelector('.cite-doc-title').textContent;
    doc.getElementById('citeViewDocBtn').click();
    await waitFor(() => doc.getElementById('docPreviewModal').hidden === false && doc.querySelector('#docPreviewBody .preview-text'), 5000, 'preview loaded');
    assert.equal(doc.getElementById('citeDrawer').hidden, true);
    assert.equal(doc.getElementById('citeOverlay').hidden, true);
    assert.equal(doc.getElementById('docPreviewTitle').textContent, expectedDocTitle);
    assert.ok(doc.querySelector('#docPreviewBody .preview-text').textContent.length > 100);
    assert.ok(doc.querySelectorAll('#docPreviewBody .preview-meta .meta-chip').length >= 4);
    assert.equal(doc.getElementById('docPreviewModal').hidden, false);
    const chunkTab = doc.querySelector('#docPreviewModal [data-preview-tab="chunks"]');
    chunkTab.click();
    await waitFor(() => doc.querySelectorAll('#docPreviewBody .chunk-item').length > 0, 1500, 'chunks render');
    const details = doc.querySelectorAll('#docPreviewBody .chunk-item');
    assert.equal(details[0].open, true);
    assert.ok(details[0].querySelector('.chunk-content').textContent.length > 0);
    assert.ok(details.every((item) => item.querySelector('.chunk-seq') && item.querySelector('.chunk-heading') && item.querySelector('.chunk-sub')));
    details[1].querySelector('summary').click();
    assert.equal(details[1].open, true);
    pressDocumentKey(app, 'Escape');
    assert.equal(doc.getElementById('docPreviewModal').hidden, true);
    await waitFor(() => doc.activeElement === card, 1200, 'focus back to citation card');
  });

  await step('复制回答（原始 Markdown）与重新生成最后一条', async () => {
    const { doc, win } = app;
    win.__clipboard = undefined;
    doc.querySelector('.message--assistant [data-action="copy-answer"]').click();
    await waitFor(() => Boolean(win.__clipboard) && win.__clipboard.includes('```js') && win.__clipboard.includes('[1]'), 1500, 'clipboard answer');
    await waitFor(() => toastTexts(doc).some((text) => text.includes('回答已复制')), 1500, 'answer copied toast');
    const before = app.chatRequests.length;
    doc.querySelector('.message--assistant [data-action="regenerate"]').click();
    await waitFor(() => app.chatRequests.length === before + 1 && lastAssistant(doc) && lastAssistant(doc).querySelector('.msg-actions'), 9000, 'regenerated');
    assert.equal(doc.querySelectorAll('.message--user').length, 1, '重新生成不应复制用户消息');
    assert.equal(doc.querySelectorAll('.message--assistant').length, 1);
    assert.deepEqual(app.chatRequests[app.chatRequests.length - 1].history, []);
    assert.ok(lastAssistant(doc).querySelector('.citation-card'));
  });

  await step('流式生成中显示停止按钮，点击停止后保留部分内容并标记已停止生成', async () => {
    const { doc } = app;
    const input = doc.getElementById('questionInput');
    typeInto(input, '请慢速回答，什么是 RAG？');
    assert.equal(doc.getElementById('sendBtn').disabled, false);
    doc.getElementById('sendBtn').click();
    await waitFor(() => lastAssistant(doc).querySelector('.md-body').textContent.length > 10 && doc.getElementById('sendBtn').classList.contains('is-stop'), 5000, 'streaming with partial content');
    assert.ok(doc.querySelector('.message--assistant .typing-caret'), '流式中应有闪烁光标');
    doc.getElementById('sendBtn').click();
    await waitFor(() => lastAssistant(doc).querySelector('.status-note--stopped'), 2500, 'stopped note');
    const stopped = lastAssistant(doc);
    assert.equal(stopped.querySelector('.status-note--stopped').textContent.includes('已停止生成'), true);
    assert.ok(stopped.querySelector('.md-body').textContent.length > 10, '停止后应保留部分正文');
    assert.equal(stopped.querySelector('.typing-caret'), null);
    assert.equal(doc.getElementById('sendBtn').classList.contains('is-stop'), false);
    assert.ok(stopped.querySelector('[data-action="regenerate"]'));
    assert.ok(stopped.querySelector('[data-action="copy-answer"]'));
  });

  await step('继续追问：history 只包含最近已完成的问答轮次（不含被停止的轮次）', async () => {
    const { doc } = app;
    const input = doc.getElementById('questionInput');
    typeInto(input, '未配置大模型时也能用吗？');
    doc.getElementById('sendBtn').click();
    await waitFor(() => doc.querySelectorAll('.message--assistant').length === 3 && lastAssistant(doc) && lastAssistant(doc).querySelector('.msg-actions'), 9000, 'third answer done');
    assert.equal(app.chatRequests.length, 4);
    const history = app.chatRequests[3].history;
    assert.equal(history.length, 2);
    assert.equal(history[0].role, 'user');
    assert.equal(history[0].content, '什么是 RAG？');
    assert.equal(history[1].role, 'assistant');
    assert.ok(history[1].content.includes('RAG'));
    assert.ok(!history.some((item) => item.content.includes('请慢速回答')));
    assert.ok(lastAssistant(doc).querySelector('.md-body').textContent.includes('抽取式'));
  });

  await step('输入校验：超过 2000 字禁用发送并提示；Shift+Enter 与输入法组合输入不误发送', async () => {
    const { doc } = app;
    const input = doc.getElementById('questionInput');
    const requestsBefore = app.chatRequests.length;
    typeInto(input, '甲'.repeat(2001));
    assert.equal(doc.getElementById('sendBtn').disabled, true);
    assert.ok(doc.getElementById('inputCount').classList.contains('is-over'));
    assert.equal(doc.getElementById('inputCount').textContent, '2001 / 2000');
    assert.ok(doc.getElementById('composer').classList.contains('is-invalid'));
    input.dispatchEvent(new DomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await sleep(30);
    assert.equal(app.chatRequests.length, requestsBefore);
    typeInto(input, '你好');
    input.dispatchEvent(new DomEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new DomEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new DomEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
    await sleep(40);
    assert.equal(app.chatRequests.length, requestsBefore);
    assert.equal(input.value, '你好');
    typeInto(input, '');
    assert.equal(doc.getElementById('sendBtn').disabled, true);
    assert.equal(doc.getElementById('composer').classList.contains('is-invalid'), false);
  });

  // ── C. 文档导入、预览、删除与 XSS 安全 ───────────────────
  await step('粘贴文本导入：模态框校验、成功刷新、恶意标题/正文按纯文本显示', async () => {
    const { doc } = app;
    const before = doc.querySelectorAll('#docList .doc-item').length;
    doc.getElementById('pasteTextBtn').click();
    await waitFor(() => doc.getElementById('pasteModal').hidden === false, 1500, 'paste modal open');
    await waitFor(() => doc.activeElement === doc.getElementById('pasteTitleInput'), 1000, 'focus paste title');
    doc.getElementById('pasteSubmitBtn').click();
    await waitFor(() => doc.getElementById('pasteFormError').hidden === false, 1500, 'paste validation');
    assert.ok(doc.getElementById('pasteFormError').textContent.includes('标题'));
    const badTitle = '<img src=x onerror=alert(1)> 粘贴安全测试';
    typeInto(doc.getElementById('pasteTitleInput'), badTitle);
    typeInto(doc.getElementById('pasteContentInput'), '# 测试标题\n\n这是粘贴导入的正文，包含 **Markdown 字面** 与 <script>alert(1)</script>。\n\n第二段内容。');
    assert.equal(doc.getElementById('pasteTitleCount').textContent, badTitle.length + ' / 120');
    assert.ok(doc.getElementById('pasteCharCount').textContent.endsWith('字'));
    doc.getElementById('pasteSubmitBtn').click();
    await waitFor(() => doc.getElementById('pasteModal').hidden === true && doc.querySelectorAll('#docList .doc-item').length === before + 1, 5000, 'paste done');
    const items = doc.querySelectorAll('#docList .doc-item');
    const pastedItem = items.find((item) => item.querySelector('.doc-title').textContent === badTitle);
    assert.ok(pastedItem, '新文档应出现在列表中');
    assert.equal(pastedItem.querySelector('.doc-type').textContent, 'PASTE');
    assert.equal(doc.querySelectorAll('#docList img').length, 0, '文档标题不应被解析成 HTML');
    assert.equal(doc.querySelectorAll('#docList script').length, 0);
    assert.ok(toastTexts(doc).some((text) => text.includes('已导入')));

    pastedItem.querySelector('.doc-main').click();
    await waitFor(() => doc.getElementById('docPreviewModal').hidden === false && doc.querySelector('#docPreviewBody .preview-text'), 5000, 'pasted preview');
    const previewText = doc.querySelector('#docPreviewBody .preview-text');
    assert.ok(previewText.textContent.includes('<script>alert(1)</script>'), '预览应保留原文文本');
    assert.equal(doc.querySelectorAll('#docPreviewBody script, #docPreviewBody img').length, 0, '预览不应执行或解析用户 HTML');
    pressDocumentKey(app, 'Escape');
    assert.equal(doc.getElementById('docPreviewModal').hidden, true);
    app.pastedTitle = badTitle;
  });

  await step('删除文档：自定义确认弹窗、取消与确认删除', async () => {
    const { doc } = app;
    const item = doc.querySelectorAll('#docList .doc-item').find((node) => node.querySelector('.doc-title').textContent === app.pastedTitle);
    assert.ok(item);
    item.querySelector('.doc-delete').click();
    await waitFor(() => doc.getElementById('deleteDocModal').hidden === false, 1500, 'delete doc modal');
    assert.equal(doc.getElementById('deleteDocName').textContent, app.pastedTitle);
    // 先按 Esc 取消
    pressDocumentKey(app, 'Escape');
    assert.equal(doc.getElementById('deleteDocModal').hidden, true);
    assert.ok(doc.querySelectorAll('#docList .doc-item').some((node) => node.querySelector('.doc-title').textContent === app.pastedTitle));
    const itemAgain = doc.querySelectorAll('#docList .doc-item').find((node) => node.querySelector('.doc-title').textContent === app.pastedTitle);
    itemAgain.querySelector('.doc-delete').click();
    await waitFor(() => doc.getElementById('deleteDocModal').hidden === false, 1500, 'delete doc modal reopen');
    doc.getElementById('deleteDocConfirmBtn').click();
    await waitFor(() => doc.getElementById('deleteDocModal').hidden === true && !doc.querySelectorAll('#docList .doc-item').some((node) => node.querySelector('.doc-title').textContent === app.pastedTitle), 5000, 'doc deleted');
  });

  await step('上传成功：乐观条目「解析中…」→ 成功刷新列表与统计；失败与超限文件提示', async () => {
    const { doc, win } = app;
    const before = doc.querySelectorAll('#docList .doc-item').length;
    const fileInput = doc.getElementById('fileInput');
    const goodFile = new win.File(['# 上传测试\n\n上传正文。'], 'upload-smoke.md', { type: 'text/markdown' });
    Object.defineProperty(fileInput, 'files', { configurable: true, get: () => [goodFile] });
    fileInput.dispatchEvent(new DomEvent('change', { bubbles: true }));
    await waitFor(() => doc.querySelectorAll('#docList .doc-item--uploading').length === 1, 1500, 'optimistic upload row');
    assert.ok(doc.querySelector('.doc-item--uploading .doc-meta').textContent.includes('解析中'));
    await waitFor(() => doc.querySelectorAll('#docList .doc-item--uploading').length === 0 && doc.querySelectorAll('#docList .doc-item').length === before + 1, 7000, 'upload done');
    assert.ok(doc.querySelectorAll('#docList .doc-title').some((node) => node.textContent === 'upload-smoke'));
    assert.ok(toastTexts(doc).some((text) => text.includes('已导入')));
    assert.ok(app.requests.some((r) => r.method === 'POST' && r.path === '/api/kbs/kb_rag/documents/upload'));

    // 超过 20MB：前端直接拦截
    const huge = { name: 'huge.pdf', size: 21 * 1024 * 1024 };
    Object.defineProperty(fileInput, 'files', { configurable: true, get: () => [huge] });
    fileInput.dispatchEvent(new DomEvent('change', { bubbles: true }));
    await sleep(40);
    assert.ok(toastTexts(doc).some((text) => text.includes('超过 20MB 上限')));

    // 422：逐条展示 details 中的原因，且乐观条目被移除
    const badFile = new win.File(['broken'], 'corrupt-fail.pdf', { type: 'application/pdf' });
    Object.defineProperty(fileInput, 'files', { configurable: true, get: () => [badFile] });
    fileInput.dispatchEvent(new DomEvent('change', { bubbles: true }));
    await waitFor(() => doc.querySelectorAll('#docList .doc-item--uploading').length === 1, 1500, 'optimistic bad upload');
    await waitFor(() => doc.querySelectorAll('#docList .doc-item--uploading').length === 0 && toastTexts(doc).some((text) => text.includes('示例错误：文件已损坏或内容无法解析')), 5000, '422 detail toast');
    assert.ok(toastTexts(doc).some((text) => text.includes('corrupt-fail.pdf')));
  });

  // ── D. 知识库 CRUD / 切换 / 重命名 / 删除 fallback / 重建索引 ──
  await step('新建知识库：空名校验、创建成功、空库欢迎态与 no_result 回答', async () => {
    const { doc } = app;
    doc.getElementById('brandNewKbBtn').click();
    await waitFor(() => doc.getElementById('kbFormModal').hidden === false, 1500, 'kb form open');
    await waitFor(() => doc.activeElement === doc.getElementById('kbNameInput'), 1000, 'focus kb name');
    doc.getElementById('kbFormSubmit').click();
    await waitFor(() => doc.getElementById('kbFormError').hidden === false, 1500, 'kb form empty error');
    assert.ok(doc.getElementById('kbFormError').textContent.includes('名称'));
    typeInto(doc.getElementById('kbNameInput'), '临时知识库');
    typeInto(doc.getElementById('kbDescInput'), '用于冒烟测试');
    assert.equal(doc.getElementById('kbNameCount').textContent, '5 / 60');
    doc.getElementById('kbFormSubmit').click();
    await waitFor(() => doc.getElementById('kbFormModal').hidden === true && doc.getElementById('chatKbName').textContent === '临时知识库', 5000, 'kb created');
    assert.equal(doc.getElementById('kbPickerName').textContent, '临时知识库');
    assert.ok(doc.querySelector('.welcome-empty-tip'), '空库应显示导入引导');
    assert.equal(doc.querySelectorAll('.prompt-card').length, 2);
    assert.equal(doc.querySelector('.prompt-card .prompt-text').textContent, '这个知识库能做什么？');
    assert.ok(doc.querySelector('#docList .doc-empty'), '文档列表空状态');
    assert.match(doc.getElementById('chatKbStats').textContent, /0 篇文档 · 0 个片段/);
    assert.equal(doc.querySelectorAll('.message').length, 0, '新库不应出现旧库消息');
    assert.ok(doc.getElementById('app').classList.contains('is-sidebar-open') === false);

    // 空库提问：返回 no_result，应显示温和提示而非错误红
    doc.querySelector('.prompt-card').click();
    await waitFor(() => doc.querySelector('.message--assistant .msg-actions'), 7000, 'empty kb answer done');
    const assistant = lastAssistant(doc);
    assert.ok(assistant.querySelector('.no-result'), '无结果提示');
    assert.ok(assistant.querySelector('.no-result').textContent.includes('未在知识库中找到足够相关的片段'));
    assert.equal(assistant.querySelectorAll('.citation-card').length, 0);
    assert.equal(assistant.querySelector('.status-note--error'), null);
    assert.ok(assistant.querySelector('.md-body').textContent.includes('未在知识库中找到'));
    app.tempKbName = '临时知识库';
  });

  await step('重命名知识库：名称与简介更新并同步到页头', async () => {
    const { doc } = app;
    doc.getElementById('kbMoreBtn').click();
    await waitFor(() => doc.getElementById('kbActionsPopover').hidden === false, 1000, 'actions popover');
    doc.querySelector('#kbActionsPopover [data-kb-action="rename"]').click();
    await waitFor(() => doc.getElementById('kbFormModal').hidden === false, 1500, 'rename modal');
    assert.equal(doc.getElementById('kbFormTitle').textContent, '重命名知识库');
    assert.equal(doc.getElementById('kbNameInput').value, '临时知识库');
    typeInto(doc.getElementById('kbNameInput'), '临时知识库·改');
    typeInto(doc.getElementById('kbDescInput'), '更新后的简介');
    doc.getElementById('kbFormSubmit').click();
    await waitFor(() => doc.getElementById('kbFormModal').hidden === true && doc.getElementById('chatKbName').textContent === '临时知识库·改', 4000, 'rename done');
    assert.equal(doc.getElementById('kbPickerName').textContent, '临时知识库·改');
    assert.equal(doc.getElementById('kbPickerDesc').textContent, '更新后的简介');
    app.tempKbName = '临时知识库·改';
  });

  await step('新建重名知识库（409）显示可读错误；再新建可删除的库', async () => {
    const { doc } = app;
    doc.getElementById('brandNewKbBtn').click();
    await waitFor(() => doc.getElementById('kbFormModal').hidden === false, 1500, 'kb form open');
    typeInto(doc.getElementById('kbNameInput'), app.tempKbName);
    doc.getElementById('kbFormSubmit').click();
    await waitFor(() => doc.getElementById('kbFormError').hidden === false, 3000, '409 error');
    assert.ok(/同名|已存在/.test(doc.getElementById('kbFormError').textContent));
    assert.equal(doc.getElementById('kbFormModal').hidden, false, '409 时不应关闭模态框');
    typeInto(doc.getElementById('kbNameInput'), '待删除库');
    doc.getElementById('kbFormSubmit').click();
    await waitFor(() => doc.getElementById('kbFormModal').hidden === true && doc.getElementById('chatKbName').textContent === '待删除库', 5000, 'second kb created');
    app.toDeleteKbName = '待删除库';
  });

  await step('删除当前知识库：警示文案、后端 fallback_kb_id 自动切换', async () => {
    const { doc } = app;
    doc.getElementById('kbMoreBtn').click();
    await waitFor(() => doc.getElementById('kbActionsPopover').hidden === false, 1000, 'actions open');
    doc.querySelector('#kbActionsPopover [data-kb-action="delete"]').click();
    await waitFor(() => doc.getElementById('deleteKbModal').hidden === false, 1500, 'delete kb modal');
    assert.equal(doc.getElementById('deleteKbName').textContent, '待删除库');
    assert.ok(doc.querySelector('#deleteKbModal .confirm-warning').textContent.includes('将同时删除其中的所有文档与索引，无法恢复'));
    doc.getElementById('deleteKbConfirmBtn').click();
    await waitFor(() => doc.getElementById('deleteKbModal').hidden === true && doc.getElementById('chatKbName').textContent === 'RAG 研究资料', 8000, 'fallback to RAG kb');
    assert.equal(doc.getElementById('kbPickerName').textContent, 'RAG 研究资料');
    assert.equal(doc.querySelectorAll('.message--assistant').length, 3, 'fallback 回 RAG 后历史消息仍在内存中');
    assert.equal(doc.querySelectorAll('#docList .doc-item').length, 4, 'RAG 文档列表应重新加载，包含已上传文档');
    assert.ok(!app.requests.some((r) => r.method === 'DELETE' && r.path.endsWith('/待删除库')));
  });

  await step('知识库切换：空白库提示与回到 RAG 后消息仍保留', async () => {
    const { doc } = app;
    doc.getElementById('kbPickerBtn').click();
    await waitFor(() => doc.getElementById('kbPopover').hidden === false, 1000, 'kb popover open');
    assert.ok(doc.querySelectorAll('#kbList .kb-option').length >= 3);
    assert.equal(doc.querySelector('#kbList .kb-option.is-selected .kb-option-name').textContent, 'RAG 研究资料');
    const emptyOption = doc.querySelectorAll('#kbList .kb-option').find((el) => el.querySelector('.kb-option-name').textContent === '空白资料库');
    assert.ok(emptyOption);
    emptyOption.click();
    await waitFor(() => doc.getElementById('chatKbName').textContent === '空白资料库', 3000, 'switch empty');
    assert.equal(doc.getElementById('kbPopover').hidden, true);
    assert.ok(doc.querySelector('.welcome-empty-tip'));
    assert.equal(doc.querySelectorAll('.message').length, 0);
    assert.equal(winStorage(app, 'zhiyuan.currentKbId'), 'kb_empty');

    doc.getElementById('kbPickerBtn').click();
    await waitFor(() => doc.getElementById('kbPopover').hidden === false, 1000, 'kb popover reopen');
    const ragOption = doc.querySelectorAll('#kbList .kb-option').find((el) => el.querySelector('.kb-option-name').textContent === 'RAG 研究资料');
    ragOption.click();
    await waitFor(() => doc.getElementById('chatKbName').textContent === 'RAG 研究资料', 3000, 'switch back rag');
    assert.equal(doc.querySelectorAll('.message--assistant').length, 3, '切回后历史消息应保留');
    assert.ok(doc.querySelectorAll('.message--user .user-bubble')[0].textContent === '什么是 RAG？');
    assert.equal(doc.querySelectorAll('#docList .doc-item').length, 4, '上传的文档也应保留在列表中');
    assert.equal(winStorage(app, 'zhiyuan.currentKbId'), 'kb_rag');
  });

  await step('重建索引：加载态、完成后 toast 与统计刷新', async () => {
    const { doc } = app;
    doc.getElementById('kbMoreBtn').click();
    await waitFor(() => doc.getElementById('kbActionsPopover').hidden === false, 1000, 'actions open');
    doc.querySelector('#kbActionsPopover [data-kb-action="reindex"]').click();
    await waitFor(() => doc.getElementById('reindexIndicator').hidden === false, 1000, 'reindex indicator');
    assert.ok(doc.getElementById('kbCard').classList.contains('is-reindexing'));
    assert.equal(doc.getElementById('kbMoreBtn').disabled, true);
    await waitFor(() => doc.getElementById('reindexIndicator').hidden === true && toastTexts(doc).some((text) => text.includes('索引重建完成')), 7000, 'reindex done');
    assert.equal(doc.getElementById('kbMoreBtn').disabled, false);
    assert.ok(doc.querySelectorAll('#docList .doc-item').length === 4);
    assert.match(doc.getElementById('chatKbStats').textContent, /4 篇文档 · \d+ 个片段/);
    assert.ok(app.requests.some((r) => r.method === 'POST' && r.path === '/api/kbs/kb_rag/reindex'));
  });

  // ── E. 设置模态框 ─────────────────────────────────────────
  await step('设置模态框：加载设置、Tab 切换、重叠校验与统一保存（不发送 api_key）', async () => {
    const { doc } = app;
    doc.getElementById('openSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsModal').hidden === false && doc.getElementById('settingsLoading').hidden === true, 4000, 'settings loaded');
    await waitFor(() => doc.activeElement === doc.getElementById('llmBaseUrl'), 1200, 'settings focus first input');
    assert.equal(doc.getElementById('llmTemperature').value, '0.2');
    assert.equal(doc.getElementById('llmTemperatureOut').textContent, '0.2');
    assert.equal(doc.getElementById('retrievalTopK').value, '5');
    assert.equal(doc.getElementById('retrievalChunkSize').value, '600');
    assert.equal(doc.getElementById('retrievalChunkOverlap').value, '80');
    assert.equal(doc.getElementById('retrievalMinScore').value, '0.12');
    assert.equal(doc.getElementById('settingsTabLlm').classList.contains('is-active'), true);
    doc.getElementById('settingsTabRetrieval').click();
    assert.equal(doc.getElementById('settingsPanelLlm').hidden, true);
    assert.equal(doc.getElementById('settingsPanelRetrieval').hidden, false);

    // 重叠 >= 分块大小：阻止保存并提示
    typeInto(doc.getElementById('retrievalChunkSize'), '200');
    typeInto(doc.getElementById('retrievalChunkOverlap'), '300');
    assert.ok(doc.getElementById('overlapHint').classList.contains('is-error'));
    assert.equal(doc.getElementById('retrievalChunkOverlap').getAttribute('aria-invalid'), 'true');
    const putsBefore = app.requests.filter((r) => r.method === 'PUT' && r.path === '/api/settings').length;
    doc.getElementById('saveSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsError').hidden === false, 1500, 'settings overlap error');
    assert.ok(doc.getElementById('settingsError').textContent.includes('分块重叠必须小于分块大小'));
    assert.equal(doc.getElementById('settingsModal').hidden, false);
    assert.equal(app.requests.filter((r) => r.method === 'PUT' && r.path === '/api/settings').length, putsBefore);

    // 改回合法值并保存：不传 api_key，一次 PUT 同时提交两组配置
    typeInto(doc.getElementById('retrievalChunkSize'), '600');
    typeInto(doc.getElementById('retrievalChunkOverlap'), '80');
    doc.getElementById('saveSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsModal').hidden === true, 4000, 'settings saved closed');
    const put = app.requests.filter((r) => r.method === 'PUT' && r.path === '/api/settings').pop();
    assert.equal(put.body.llm.base_url, '');
    assert.equal(put.body.llm.model, '');
    assert.equal(put.body.llm.temperature, 0.2);
    assert.equal(Object.prototype.hasOwnProperty.call(put.body.llm, 'api_key'), false, '普通保存且密钥留空时不应传 api_key');
    assert.deepEqual(put.body.retrieval, { top_k: 5, chunk_size: 600, chunk_overlap: 80, min_score: 0.12 });
    assert.ok(toastTexts(doc).some((text) => text.includes('设置已保存')));
    assert.equal(doc.getElementById('modeText').textContent, '本地检索模式');
  });

  await step('模型服务：密钥显隐、测试连接、保存后切换模式徽标', async () => {
    const { doc, win } = app;
    doc.getElementById('openSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsModal').hidden === false && doc.getElementById('settingsLoading').hidden === true, 4000, 'settings reopen');
    const keyInput = doc.getElementById('llmApiKey');
    assert.equal(keyInput.type, 'password');
    doc.getElementById('toggleKeyBtn').click();
    assert.equal(keyInput.type, 'text');
    assert.equal(doc.getElementById('toggleKeyBtn').getAttribute('aria-pressed'), 'true');
    doc.getElementById('toggleKeyBtn').click();
    assert.equal(keyInput.type, 'password');
    typeInto(doc.getElementById('llmBaseUrl'), 'https://api.deepseek.com/v1');
    typeInto(keyInput, 'sk-test-frontend-123456');
    typeInto(doc.getElementById('llmModel'), 'deepseek-chat');
    doc.getElementById('testConnectionBtn').click();
    await waitFor(() => doc.getElementById('testResult').hidden === false && doc.getElementById('testResult').classList.contains('is-ok'), 4000, 'test connection result');
    assert.ok(doc.getElementById('testResult').textContent.includes('连接成功'));
    assert.ok(doc.getElementById('testResult').textContent.includes('ms'));
    assert.ok(doc.getElementById('testResult').textContent.includes('deepseek-chat'));
    const testReq = app.requests.filter((r) => r.method === 'POST' && r.path === '/api/settings/test').pop();
    assert.equal(testReq.body.llm.api_key, 'sk-test-frontend-123456');
    assert.equal(testReq.body.llm.base_url, 'https://api.deepseek.com/v1');
    assert.equal(testReq.body.llm.model, 'deepseek-chat');

    doc.getElementById('saveSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsModal').hidden === true && doc.getElementById('modeText').textContent === 'deepseek-chat', 5000, 'mode llm');
    assert.ok(doc.getElementById('modeDot').classList.contains('is-llm'));
    assert.ok(doc.getElementById('modeSub').textContent.includes('模型服务'));
    const saved = await mockJson('GET', '/api/settings');
    assert.equal(saved.data.llm.api_key_set, true);
    assert.ok(!JSON.stringify(saved.data).includes('sk-test-frontend-123456'));
    const put = app.requests.filter((r) => r.method === 'PUT' && r.path === '/api/settings').pop();
    assert.equal(put.body.llm.api_key, 'sk-test-frontend-123456');
    win.__savedMask = saved.data.llm.api_key_masked;
    // 保存后发问：模式、模型徽标来自 meta
    const input = doc.getElementById('questionInput');
    typeInto(input, '未配置大模型时也能用吗？');
    doc.getElementById('sendBtn').click();
    await waitFor(() => doc.querySelectorAll('.message--assistant').length === 4 && lastAssistant(doc).querySelector('.msg-actions'), 9000, 'llm mode answer done');
    assert.equal(lastAssistant(doc).querySelector('.assistant-badge').textContent, 'deepseek-chat');
    assert.ok(lastAssistant(doc).querySelector('.assistant-badge').classList.contains('assistant-badge--llm'));
  });

  await step('已保存密钥：占位提示脱敏、留空保存仍不传 api_key 且后端保留密钥', async () => {
    const { doc, win } = app;
    doc.getElementById('openSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsModal').hidden === false && doc.getElementById('settingsLoading').hidden === true, 4000, 'settings reopen 2');
    const keyInput = doc.getElementById('llmApiKey');
    assert.equal(keyInput.value, '');
    assert.ok(keyInput.placeholder.includes('已保存 · ' + win.__savedMask + '，留空保持不变'));
    assert.equal(doc.getElementById('clearKeyBtn').hidden, false);
    assert.equal(doc.getElementById('clearKeyBtn').textContent, '清除密钥');
    assert.ok(doc.getElementById('keyStatusHint').textContent.includes('已保存密钥'));
    doc.getElementById('saveSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsModal').hidden === true, 4000, 'settings saved 2');
    const put = app.requests.filter((r) => r.method === 'PUT' && r.path === '/api/settings').pop();
    assert.equal(Object.prototype.hasOwnProperty.call(put.body.llm, 'api_key'), false, '留空保存时不得传 api_key');
    const saved = await mockJson('GET', '/api/settings');
    assert.equal(saved.data.llm.api_key_set, true, '后端应保留已保存密钥');
    assert.equal(doc.getElementById('modeText').textContent, 'deepseek-chat');
  });

  await step('清除密钥：显式传 api_key=""，保存后回到本地检索模式；测试连接留空省略密钥', async () => {
    const { doc } = app;
    doc.getElementById('openSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsModal').hidden === false && doc.getElementById('settingsLoading').hidden === true, 4000, 'settings reopen 3');
    // 测试连接：密钥输入框留空 → 请求体省略 api_key（后端使用已保存密钥）
    doc.getElementById('testConnectionBtn').click();
    await waitFor(() => doc.getElementById('testResult').classList.contains('is-ok'), 4000, 'test with saved key');
    const testReq = app.requests.filter((r) => r.method === 'POST' && r.path === '/api/settings/test').pop();
    assert.equal(Object.prototype.hasOwnProperty.call(testReq.body.llm, 'api_key'), false);

    doc.getElementById('clearKeyBtn').click();
    assert.equal(doc.getElementById('clearKeyBtn').textContent, '撤销清除');
    assert.ok(doc.getElementById('keyStatusHint').textContent.includes('将清除'));
    assert.equal(doc.getElementById('llmApiKey').placeholder.includes('保存后替换'), true);
    // 撤销 → 再清除，确认状态自洽
    doc.getElementById('clearKeyBtn').click();
    assert.equal(doc.getElementById('clearKeyBtn').textContent, '清除密钥');
    doc.getElementById('clearKeyBtn').click();
    doc.getElementById('saveSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsModal').hidden === true && doc.getElementById('modeText').textContent === '本地检索模式', 5000, 'cleared mode local');
    const put = app.requests.filter((r) => r.method === 'PUT' && r.path === '/api/settings').pop();
    assert.equal(put.body.llm.api_key, '');
    const saved = await mockJson('GET', '/api/settings');
    assert.equal(saved.data.llm.api_key_set, false);
    assert.ok(doc.getElementById('modeDot').classList.contains('is-local'));
  });

  await step('流中途 error 事件：保留部分回答、显示错误条与 toast、可重新生成', async () => {
    const { doc } = app;
    const beforeCount = doc.querySelectorAll('.message--assistant').length;
    const input = doc.getElementById('questionInput');
    typeInto(input, '请测试流错误');
    doc.getElementById('sendBtn').click();
    await waitFor(() => lastAssistant(doc).querySelector('.status-note--error'), 8000, 'stream error note');
    const assistant = lastAssistant(doc);
    assert.equal(doc.querySelectorAll('.message--assistant').length, beforeCount + 1);
    assert.ok(assistant.querySelector('.status-note--error').textContent.includes('模拟的流式中断错误'));
    assert.ok(assistant.querySelector('.md-body').textContent.length > 5, '应保留已生成的部分内容');
    assert.ok(assistant.querySelector('[data-action="regenerate"]'));
    assert.ok(toastTexts(doc).some((text) => text.includes('生成中断')));
    assert.equal(doc.getElementById('sendBtn').classList.contains('is-stop'), false);
    // 重新生成该条（mock 仍会报错，但应先清空旧内容再流式）
    lastAssistant(doc).querySelector('[data-action="regenerate"]').click();
    await waitFor(() => doc.querySelectorAll('.message--assistant').length === beforeCount + 1 && lastAssistant(doc).querySelector('.status-note--error'), 8000, 'regenerate error done');
    assert.equal(doc.querySelectorAll('.message--user').length, doc.querySelectorAll('.message--assistant').length);
  });

  await step('设置模态框：服务不可用错误态与重试', async () => {
    const { doc } = app;
    app.offline = true;
    doc.getElementById('openSettingsBtn').click();
    await waitFor(() => doc.getElementById('settingsLoadError').hidden === false, 4000, 'settings load error');
    assert.equal(doc.getElementById('saveSettingsBtn').disabled, true);
    assert.equal(doc.getElementById('testConnectionBtn').disabled, true);
    app.offline = false;
    doc.getElementById('settingsRetryBtn').click();
    await waitFor(() => doc.getElementById('settingsLoading').hidden === true && doc.getElementById('settingsLoadError').hidden === true, 4000, 'settings retry success');
    assert.equal(doc.getElementById('saveSettingsBtn').disabled, false);
    pressDocumentKey(app, 'Escape');
    assert.equal(doc.getElementById('settingsModal').hidden, true);
  });

  // ── F. 移动端侧栏抽屉 ────────────────────────────────────
  app = await createApp({ reset: false, width: 390, height: 844 });
  currentApp = app;
  await step('窄屏（390px）：汉堡无头侧栏抽屉的打开、焦点、Esc 关闭与选择知识库后自动收起', async () => {
    const { doc } = app;
    const toggle = doc.getElementById('menuToggleBtn');
    toggle.focus();
    toggle.click();
    await waitFor(() => doc.getElementById('app').classList.contains('is-sidebar-open'), 1000, 'sidebar open');
    assert.equal(doc.getElementById('sidebarOverlay').hidden, false);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(doc.body.style.overflow, 'hidden');
    await waitFor(() => doc.activeElement === doc.getElementById('closeSidebarBtn'), 1200, 'focus sidebar close');
    pressDocumentKey(app, 'Escape');
    assert.equal(doc.getElementById('app').classList.contains('is-sidebar-open'), false);
    assert.equal(doc.getElementById('sidebarOverlay').hidden, true);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    await waitFor(() => doc.activeElement === toggle, 1200, 'focus back to menu toggle');

    toggle.click();
    await waitFor(() => doc.getElementById('app').classList.contains('is-sidebar-open'), 1000, 'sidebar reopen');
    doc.getElementById('kbPickerBtn').click();
    await waitFor(() => doc.getElementById('kbPopover').hidden === false, 1000, 'mobile kb popover');
    const emptyOption = doc.querySelectorAll('#kbList .kb-option').find((el) => el.querySelector('.kb-option-name').textContent === '空白资料库');
    emptyOption.click();
    await waitFor(() => doc.getElementById('chatKbName').textContent === '空白资料库', 3000, 'mobile switch kb');
    assert.equal(doc.getElementById('app').classList.contains('is-sidebar-open'), false);
    assert.equal(doc.getElementById('sidebarOverlay').hidden, true);
    assert.equal(doc.body.style.overflow, '');
    assert.ok(doc.querySelector('.welcome-empty-tip'));
  });

  // ── G. 后端不可达与重试恢复 ──────────────────────────────
  app = await createApp({ offline: true, width: 1280, height: 800 });
  currentApp = app;
  await step('后端不可达：主区显示友善错误状态与重试按钮，输入区禁用；恢复后重试成功', async () => {
    const { doc } = app;
    assert.ok(doc.querySelector('.fatal-state'), '应显示错误态');
    assert.ok(doc.querySelector('.fatal-state h2').textContent.includes('无法连接到知渊服务'));
    assert.ok(doc.querySelector('.fatal-state p').textContent.includes('请确认知渊服务已启动'));
    assert.equal(doc.getElementById('modeText').textContent, '服务未连接');
    assert.equal(doc.getElementById('questionInput').disabled, true);
    assert.equal(doc.getElementById('sendBtn').disabled, true);
    assert.equal(doc.getElementById('kbPickerBtn').disabled, true);
    assert.equal(doc.getElementById('brandNewKbBtn').disabled, true);
    const retry = doc.querySelector('[data-action="retry-bootstrap"]');
    assert.ok(retry);
    app.offline = false;
    retry.click();
    await waitFor(() => doc.querySelector('.welcome') && doc.getElementById('modeText').textContent === '本地检索模式', 8000, 'retry bootstrap success');
    assert.equal(doc.getElementById('questionInput').disabled, false);
    assert.equal(doc.getElementById('kbPickerBtn').disabled, false);
    assert.equal(doc.getElementById('kbPickerName').textContent, 'RAG 研究资料');
    assert.equal(doc.querySelectorAll('#docList .doc-item').length, 3);
  });

  await resetMock();
  console.log('\n' + passed + ' app smoke steps passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

function winStorage(app, key) {
  return app.ctx.localStorage.getItem(key);
}
