/*
 * 知渊 RAG 知识库 — 真实浏览器端到端验收（主智能体）
 * 依赖：仅 Node.js 24 内置模块（fetch / WebSocket / child_process），无 npm 包。
 * 运行：先启动后端 http://127.0.0.1:18760，再执行
 *   C:\...\_shared\bin\node.bat projects\rag-kb\tests\e2e_browser.js
 * 产出：projects/rag-kb/tests/_tmp/e2e_shots/*.png、e2e_report.json
 * 说明：会在默认知识库上传 1 篇临时文档并在结束时通过界面删除；会创建并删除一个临时知识库。
 */
'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'tests', '_tmp');
const SHOTS = path.join(TMP, 'e2e_shots');
const PROFILE = path.join(TMP, 'e2e_edge_profile');
const BASE = process.env.RAG_E2E_BASE || 'http://127.0.0.1:18760';
const EDGE = process.env.RAG_E2E_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const DEBUG_PORT = 9333;
const VIEW = { width: 1440, height: 920 };
const MOBILE = { width: 390, height: 844 };

fs.mkdirSync(SHOTS, { recursive: true });
fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(PROFILE, { recursive: true });

const report = { startedAt: new Date().toISOString(), base: BASE, steps: [], consoleErrors: [], failed: 0 };

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function log(msg) { console.log(msg); }
function check(name, cond, detail) {
  const ok = Boolean(cond);
  report.steps.push({ name, ok, detail: detail === undefined ? '' : String(detail) });
  if (!ok) report.failed += 1;
  log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail !== undefined && detail !== '' ? ' — ' + String(detail).slice(0, 220) : ''}`);
  return ok;
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error('WebSocket error: ' + (e.message || e.type))), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch (_) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result || {});
        return;
      }
      if (msg.method) {
        const cbs = this.listeners.get(msg.method) || [];
        for (const cb of cbs) { try { cb(msg.params || {}); } catch (_) { /* ignore */ } }
      }
    });
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }
  async send(method, params) {
    await this.opened;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function main() {
  // 0) 后端健康检查
  const health = await (await fetch(BASE + '/api/health')).json();
  check('后端健康检查', health.status === 'ok', JSON.stringify(health));

  // 1) 启动无头 Edge
  const args = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--disable-background-networking',
    '--remote-debugging-port=' + DEBUG_PORT, '--remote-allow-origins=*',
    '--user-data-dir=' + PROFILE,
    '--window-size=' + VIEW.width + ',' + VIEW.height,
    '--force-device-scale-factor=1',
    '--hide-crash-restore-bubble',
    'about:blank',
  ];
  const edge = spawn(EDGE, args, { stdio: 'ignore', windowsHide: true });
  report.edgePid = edge.pid;
  let cdp = null;
  try {
    let target = null;
    for (let i = 0; i < 80 && !target; i++) {
      await sleep(300);
      try {
        const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
        target = list.find(t => t.type === 'page') || null;
      } catch (_) { /* not ready */ }
    }
    if (!target) throw new Error('无法连接到 Edge DevTools（端口 ' + DEBUG_PORT + '）');
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.opened;

    const consoleErrors = report.consoleErrors;
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') consoleErrors.push('console.error: ' + (p.args || []).map(a => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(' '));
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails || {};
      consoleErrors.push('exception: ' + (d.exception && d.exception.description ? d.exception.description : d.text));
    });
    cdp.on('Log.entryAdded', (p) => {
      const e = p.entry || {};
      if (e.level === 'error' && !/favicon\.ico/.test(e.text || '')) consoleErrors.push('log: ' + e.text + ' ' + (e.url || ''));
    });
    cdp.on('Network.loadingFailed', (p) => {
      if (p.errorText && !/ERR_ABORTED/.test(p.errorText)) consoleErrors.push('network.loadingFailed: ' + p.errorText + ' ' + (p.type || ''));
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');
    await cdp.send('DOM.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: 1, mobile: false });

    async function evalJS(expression) {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error('页面脚本异常: ' + (d.exception && d.exception.description ? d.exception.description : d.text) + '\nEXPR: ' + expression.slice(0, 300));
      }
      return r.result ? r.result.value : undefined;
    }
    async function waitFor(expression, timeoutMs, label) {
      const deadline = Date.now() + (timeoutMs || 15000);
      let last;
      while (Date.now() < deadline) {
        try { last = await evalJS(expression); if (last) return last; } catch (e) { last = 'ERR ' + e.message; }
        await sleep(140);
      }
      throw new Error('等待超时: ' + (label || expression) + '（最后结果: ' + String(last).slice(0, 200) + '）');
    }
    async function shot(name) {
      await sleep(450);
      const r = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const file = path.join(SHOTS, name);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      return file;
    }
    async function fill(selector, value) {
      const sel = JSON.stringify(selector);
      const val = JSON.stringify(value);
      return evalJS(`(() => { const el = document.querySelector(${sel}); if (!el) return {ok:false, why:'not found'}; const proto = Object.getPrototypeOf(el); const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value'); if (el.focus) el.focus(); if (desc && desc.set) desc.set.call(el, ${val}); else el.value = ${val}; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); return {ok:true, value: el.value}; })()`);
    }
    async function api(method, p, body) {
      const init = { method, headers: {} };
      if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      const res = await fetch(BASE + p, init);
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch (_) {}
      return { status: res.status, json, text };
    }

    // 2) 打开首页
    await cdp.send('Page.navigate', { url: BASE + '/' });
    await waitFor(`document.readyState === 'complete'`, 15000, '页面加载');
    await waitFor(`document.querySelector('#app') && document.querySelector('#app').dataset.ready === 'true'`, 20000, '应用就绪');
    await sleep(700);

    const home = await evalJS(`(() => ({
      title: document.title,
      kbName: document.querySelector('#kbPickerName').textContent.trim(),
      stats: document.querySelector('#kbPickerStats').textContent.trim(),
      docCount: document.querySelectorAll('#docList .doc-item').length,
      mode: document.querySelector('#modeText') ? document.querySelector('#modeText').textContent.trim() : '',
      promptCards: document.querySelectorAll('.prompt-card').length,
      welcomeTitle: document.querySelector('#welcomeTitle') ? document.querySelector('#welcomeTitle').textContent.trim() : '',
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      composerVisible: !!document.querySelector('#questionInput') && document.querySelector('#questionInput').getBoundingClientRect().height > 0,
    }))()`);
    log('HOME: ' + JSON.stringify(home));
    check('首页标题为 知渊 · RAG 知识库', /知渊/.test(home.title), home.title);
    check('默认知识库与 3 篇种子文档已加载', home.kbName === '默认知识库' && home.docCount === 3, `${home.kbName} / ${home.docCount} / ${home.stats}`);
    check('欢迎态渲染（标题、示例问法、输入区）', home.promptCards >= 3 && home.composerVisible && home.welcomeTitle.length > 0, `promptCards=${home.promptCards}, title=${home.welcomeTitle}`);
    check('桌面端无横向溢出', home.overflowX <= 0, 'overflowX=' + home.overflowX);
    check('未配置模型时显示本地模式', /本地|检索/.test(home.mode), home.mode);
    await shot('01-welcome.png');

    // 3) 提问「什么是 RAG？」
    await fill('#questionInput', '什么是 RAG？');
    await waitFor(`!document.querySelector('#sendBtn').disabled`, 5000, '发送按钮可用');
    await evalJS(`document.querySelector('#sendBtn').click(); true`);
    await waitFor(`document.querySelectorAll('.message--assistant').length >= 1`, 8000, '助手消息出现');
    await waitFor(`document.querySelectorAll('.message--assistant').length >= 1 && document.querySelector('#sendBtn').classList.contains('is-stop') === false && document.querySelectorAll('.message--assistant .msg-actions').length >= 1`, 30000, '第一轮回答完成');
    await sleep(500);
    const a1 = await evalJS(`(() => {
      const m = document.querySelectorAll('.message--assistant')[document.querySelectorAll('.message--assistant').length - 1];
      return {
        text: m.querySelector('.md-body') ? m.querySelector('.md-body').innerText : '',
        citations: Array.from(m.querySelectorAll('.citation-card')).map(c => ({ n: c.dataset.cite, title: (c.querySelector('.citation-title')||{}).textContent || '', heading: (c.querySelector('.citation-heading')||{}).innerText || '', score: (c.querySelector('.citation-score')||{}).innerText || '' })),
        citeRefs: m.querySelectorAll('.cite-ref').length,
        badge: (m.querySelector('.assistant-badge')||{}).textContent || '',
        userBubble: (document.querySelector('.user-bubble')||{}).textContent || '',
      };
    })()`);
    log('ANSWER1: ' + JSON.stringify({ ...a1, text: a1.text.slice(0, 160) }));
    check('用户提问气泡正确回显', a1.userBubble.includes('什么是 RAG'), a1.userBubble);
    check('助手回答非空且为本地摘录模式', a1.text.length > 30 && /本地摘录/.test(a1.badge), `len=${a1.text.length}, badge=${a1.badge}`);
    check('回答含引用标记 [n] 且来源卡片 >= 1', a1.citeRefs >= 1 && a1.citations.length >= 1, `citeRefs=${a1.citeRefs}, cards=${a1.citations.length}`);
    check('第一条来源命中《检索增强生成（RAG）技术白皮书》', /RAG/.test(a1.citations[0] ? a1.citations[0].title : '') && /什么是 RAG/.test(a1.citations[0] ? a1.citations[0].heading : ''), JSON.stringify(a1.citations[0] || {}));
    await shot('02-answer.png');

    // 滚到对话顶部再拍一张，确认问题+回答开头呈现
    await evalJS(`(() => { const s = document.querySelector('#chatScroll'); s.scrollTop = 0; return true; })()`);
    await sleep(350);
    await shot('03-answer-top.png');
    // 回到底部（输入区仍可用）
    await evalJS(`(() => { const s = document.querySelector('#chatScroll'); s.scrollTop = s.scrollHeight; return true; })()`);
    await sleep(300);

    // 4) 点击引用卡片打开抽屉
    await evalJS(`document.querySelector('.message--assistant .citation-card').click(); true`);
    await waitFor(`document.querySelector('#citeDrawer') && document.querySelector('#citeDrawer').hidden === false`, 5000, '引用抽屉打开');
    await sleep(650);
    const drawer = await evalJS(`(() => ({ title: document.querySelector('#citeDrawerTitle').textContent.trim(), badge: document.querySelector('#citeIndexBadge').textContent.trim(), body: document.querySelector('#citeBody').innerText.slice(0, 600), overlayVisible: document.querySelector('#citeOverlay').hidden === false }))()`);
    log('DRAWER: ' + JSON.stringify({ title: drawer.title, badge: drawer.badge, body: drawer.body.slice(0, 120) }));
    check('引用抽屉展示命中片段与相关度', drawer.body.length > 60 && /相关度|片段/.test(drawer.body) && drawer.badge.includes('1'), `badge=${drawer.badge}, bodyLen=${drawer.body.length}`);
    await shot('04-citation-drawer.png');

    // 抽屉里「查看文档全文」应打开文档预览
    await evalJS(`document.querySelector('#citeViewDocBtn').click(); true`);
    await waitFor(`document.querySelector('#docPreviewModal').hidden === false`, 6000, '从引用抽屉打开文档预览');
    await sleep(700);
    const prev = await evalJS(`(() => ({ title: document.querySelector('#docPreviewTitle').textContent.trim(), bodyLen: document.querySelector('#docPreviewBody').innerText.length, chunks: Array.from(document.querySelectorAll('.preview-tab')).map(t => t.innerText.trim()) }))()`);
    log('PREVIEW: ' + JSON.stringify(prev));
    check('文档预览展示全文', prev.title.length > 0 && prev.bodyLen > 100, `title=${prev.title}, bodyLen=${prev.bodyLen}`);
    await shot('05-doc-preview.png');
    // 切到切块视图
    await evalJS(`(() => { const t = Array.from(document.querySelectorAll('#docPreviewModal .preview-tab')).find(x => /切块/.test(x.innerText)); if (t) t.click(); return true; })()`);
    await sleep(500);
    await shot('06-doc-preview-chunks.png');
    // 关闭预览
    await evalJS(`(() => { const btn = document.querySelector('#docPreviewModal [data-modal-close]'); btn.click(); return true; })()`);
    await waitFor(`document.querySelector('#docPreviewModal').hidden === true`, 5000, '关闭文档预览');
    await sleep(350);
    // 抽屉若仍开着则关闭
    const drawerStill = await evalJS(`document.querySelector('#citeDrawer').hidden === false`);
    if (drawerStill) {
      await evalJS(`document.querySelector('#citeCloseBtn').click(); true`);
      await waitFor(`document.querySelector('#citeDrawer').hidden === true`, 5000, '关闭引用抽屉');
      await sleep(300);
    }

    // 5) 从侧栏点击文档打开预览（先关闭已开面板）
    await evalJS(`(() => { if (document.querySelector('#docPreviewModal').hidden === false) document.querySelector('#docPreviewModal [data-modal-close]').click(); return true; })()`);
    await sleep(250);
    await evalJS(`document.querySelector('#docList .doc-main').click(); true`);
    await waitFor(`document.querySelector('#docPreviewModal').hidden === false`, 6000, '侧栏文档预览打开');
    await sleep(800);
    await shot('07-doc-preview-sidebar.png');
    await evalJS(`document.querySelector('#docPreviewModal [data-modal-close]').click(); true`);
    await waitFor(`document.querySelector('#docPreviewModal').hidden === true`, 5000, '关闭侧栏预览');
    await sleep(300);

    // 6) 设置弹窗
    await evalJS(`document.querySelector('#openSettingsBtn').click(); true`);
    await waitFor(`document.querySelector('#settingsModal').hidden === false`, 5000, '设置弹窗打开');
    await waitFor(`document.querySelector('#settingsLoading').hidden === true`, 8000, '设置加载完成');
    await sleep(450);
    const st = await evalJS(`(() => ({ baseUrl: document.querySelector('#llmBaseUrl').value, model: document.querySelector('#llmModel').value, keyPlaceholder: document.querySelector('#llmApiKey').placeholder, keyValue: document.querySelector('#llmApiKey').value }))()`);
    log('SETTINGS: ' + JSON.stringify(st));
    check('设置弹窗加载服务端配置（未配置模型）', st.baseUrl === '' && st.model === '' && st.keyValue === '', JSON.stringify(st));
    await shot('08-settings-llm.png');
    await evalJS(`document.querySelector('#settingsTabRetrieval').click(); true`);
    await sleep(550);
    const rt = await evalJS(`(() => ({ topK: document.querySelector('#retrievalTopK').value, size: document.querySelector('#retrievalChunkSize').value, overlap: document.querySelector('#retrievalChunkOverlap').value, minScore: document.querySelector('#retrievalMinScore').value }))()`);
    log('RETRIEVAL: ' + JSON.stringify(rt));
    check('检索参数回显默认值（TopK 5 / 600 / 80 / 0.12）', rt.topK === '5' && rt.size === '600' && rt.overlap === '80' && Number(rt.minScore) === 0.12, JSON.stringify(rt));
    await shot('09-settings-retrieval.png');
    await evalJS(`document.querySelector('#settingsModal [data-modal-close]').click(); true`);
    await waitFor(`document.querySelector('#settingsModal').hidden === true`, 5000, '关闭设置弹窗');
    await sleep(300);

    // 7) 通过真实上传控件上传一篇独特文档
    const upload = await evalJS(`(() => {
      const content = '# 星尘项目值班规范\\n\\n## 值班安排\\n\\n星尘项目夜间值班负责人是岚舟，每两小时巡检一次集群状态，紧急联系电话分机 8421。\\n\\n## 故障升级\\n\\n遇到 P1 故障时须在 10 分钟内升级至值班经理顾南。\\n';
      const file = new File([content], '星尘项目值班规范.md', { type: 'text/markdown' });
      const dt = new DataTransfer(); dt.items.add(file);
      const input = document.querySelector('#fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { count: input.files.length, name: file.name, size: file.size };
    })()`);
    log('UPLOAD: ' + JSON.stringify(upload));
    await waitFor(`(async () => { const r = await fetch('/api/kbs/kb_default/documents').then(x => x.json()); return r.items.some(d => d.title.includes('星尘项目值班规范')); })()`, 20000, '上传文档入库');
    await waitFor(`Array.from(document.querySelectorAll('#docList .doc-title')).some(el => el.textContent.includes('星尘项目值班规范')) && !document.querySelector('.doc-item--uploading')`, 15000, '侧栏出现新文档');
    await sleep(700);
    const afterUpload = await evalJS(`(() => ({ docCount: document.querySelectorAll('#docList .doc-item').length, titles: Array.from(document.querySelectorAll('#docList .doc-title')).map(e => e.textContent.trim()), stats: document.querySelector('#kbPickerStats').textContent.trim() }))()`);
    log('AFTER UPLOAD: ' + JSON.stringify(afterUpload));
    check('上传后侧栏文档列表更新为 4 篇', afterUpload.docCount === 4 && afterUpload.titles.some(t => t.includes('星尘项目值班规范')), `count=${afterUpload.docCount}, stats=${afterUpload.stats}`);
    await shot('10-uploaded.png');

    // 8) 就新上传的文档提问
    await fill('#questionInput', '星尘项目夜间值班负责人是谁？');
    await waitFor(`!document.querySelector('#sendBtn').disabled`, 5000, '发送按钮可用（第二轮）');
    await evalJS(`document.querySelector('#sendBtn').click(); true`);
    await waitFor(`document.querySelectorAll('.message--assistant').length >= 2`, 8000, '第二轮助手消息出现');
    await waitFor(`document.querySelectorAll('.message--assistant').length >= 2 && document.querySelector('#sendBtn').classList.contains('is-stop') === false && document.querySelectorAll('.message--assistant .msg-actions').length >= 2`, 30000, '第二轮回答完成');
    await sleep(500);
    const a2 = await evalJS(`(() => {
      const m = document.querySelectorAll('.message--assistant')[document.querySelectorAll('.message--assistant').length - 1];
      const cards = Array.from(m.querySelectorAll('.citation-card'));
      return {
        text: m.querySelector('.md-body') ? m.querySelector('.md-body').innerText : '',
        citations: cards.map(c => ({ n: c.dataset.cite, title: (c.querySelector('.citation-title')||{}).textContent || '', heading: (c.querySelector('.citation-heading')||{}).innerText || '' })),
        hasXindoc: cards.some(c => c.innerText.includes('星尘项目值班规范')),
        hasNoResult: !!m.querySelector('.no-result'),
      };
    })()`);
    log('ANSWER2: ' + JSON.stringify({ ...a2, text: a2.text.slice(0, 180) }));
    check('新上传文档可被检索并回答问题（含“岚舟”）', /岚舟/.test(a2.text) && a2.hasXindoc && !a2.hasNoResult, a2.text.slice(0, 120));
    check('新文档引用卡片带小节路径', a2.citations.some(c => /值班安排/.test(c.heading)), JSON.stringify(a2.citations));
    await shot('11-upload-answer.png');

    // 打开新文档的引用抽屉
    await evalJS(`(() => { const m = document.querySelectorAll('.message--assistant')[document.querySelectorAll('.message--assistant').length - 1]; const card = Array.from(m.querySelectorAll('.citation-card')).find(c => c.innerText.includes('星尘项目值班规范')); if (card) card.click(); return !!card; })()`);
    await waitFor(`document.querySelector('#citeDrawer').hidden === false`, 5000, '新文档引用抽屉打开');
    await sleep(650);
    const drawer2 = await evalJS(`(() => ({ body: document.querySelector('#citeBody').innerText }))()`);
    check('引用抽屉展示新文档原文片段', /岚舟/.test(drawer2.body) && /8421/.test(drawer2.body), 'bodyLen=' + drawer2.body.length);
    await shot('12-citation-drawer-upload.png');
    await evalJS(`document.querySelector('#citeCloseBtn').click(); true`);
    await waitFor(`document.querySelector('#citeDrawer').hidden === true`, 5000, '关闭新文档引用抽屉');
    await sleep(300);

    // 9) 移动端视图截图（同一会话）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: MOBILE.width, height: MOBILE.height, deviceScaleFactor: 2, mobile: true });
    await sleep(600);
    await shot('13-mobile-answer.png');
    // 移动端侧栏抽屉
    await evalJS(`(() => { const b = document.querySelector('#menuToggleBtn'); if (b) b.click(); return !!b; })()`);
    await sleep(600);
    await shot('14-mobile-sidebar.png');
    await evalJS(`(() => { const c = document.querySelector('#closeSidebarBtn'); if (c) c.click(); return true; })()`);
    await sleep(400);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: 1, mobile: false });
    await sleep(500);

    // 10) 通过界面删除刚上传的文档
    await evalJS(`(() => { const item = Array.from(document.querySelectorAll('#docList .doc-item')).find(el => (el.querySelector('.doc-title')||{}).textContent.includes('星尘项目值班规范')); if (!item) return false; item.querySelector('[data-doc-delete]').click(); return true; })()`);
    await waitFor(`document.querySelector('#deleteDocModal').hidden === false`, 5000, '删除文档确认框');
    await sleep(450);
    await shot('15-delete-doc-confirm.png');
    await evalJS(`document.querySelector('#deleteDocConfirmBtn').click(); true`);
    await waitFor(`document.querySelector('#deleteDocModal').hidden === true`, 10000, '删除文档完成并关闭确认框');
    await waitFor(`!Array.from(document.querySelectorAll('#docList .doc-title')).some(el => el.textContent.includes('星尘项目值班规范'))`, 10000, '侧栏文档已移除');
    await sleep(500);
    const docsAfter = await api('GET', '/api/kbs/kb_default/documents');
    const titlesAfter = (docsAfter.json.items || []).map(d => d.title);
    check('删除文档后后端仅剩 3 篇种子文档', docsAfter.json.items.length === 3 && !titlesAfter.some(t => t.includes('星尘项目值班规范')), JSON.stringify(titlesAfter));
    const searchAfter = await api('POST', '/api/search', { kb_id: 'kb_default', query: '星尘项目夜间值班负责人是谁' });
    check('删除后检索不再命中已删除文档', (searchAfter.json.results || []).every(r => !r.doc_title.includes('星尘项目值班规范')), 'results=' + (searchAfter.json.results || []).length);
    await shot('16-after-delete.png');

    // 11) 新建临时知识库（空库）并问一个必然无答案的问题，验证 no_result 提示；随后通过界面删除
    await evalJS(`document.querySelector('#brandNewKbBtn').click(); true`);
    await waitFor(`document.querySelector('#kbFormModal').hidden === false`, 5000, '新建知识库弹窗');
    await fill('#kbNameInput', '验收临时库');
    await fill('#kbDescInput', '端到端验收用，稍后删除');
    await sleep(250);
    await shot('17-new-kb-modal.png');
    await evalJS(`document.querySelector('#kbFormSubmit').click(); true`);
    await waitFor(`document.querySelector('#kbPickerName').textContent.trim() === '验收临时库'`, 10000, '切换到新建知识库');
    await waitFor(`document.querySelector('#kbFormModal').hidden === true`, 6000, '新建弹窗关闭');
    await sleep(700);
    const emptyKb = await evalJS(`(() => ({ docCount: document.querySelectorAll('#docList .doc-item').length, emptyTip: !!document.querySelector('.doc-empty'), stats: document.querySelector('#kbPickerStats').textContent.trim(), welcome: !!document.querySelector('#welcomeTitle') }))()`);
    log('NEW KB: ' + JSON.stringify(emptyKb));
    check('新建空知识库显示空文档与欢迎态', emptyKb.docCount === 0 && emptyKb.emptyTip && emptyKb.welcome, JSON.stringify(emptyKb));
    await shot('18-new-kb-empty.png');

    await fill('#questionInput', '年假有几天？');
    await waitFor(`!document.querySelector('#sendBtn').disabled`, 5000, '发送按钮可用（空库）');
    await evalJS(`document.querySelector('#sendBtn').click(); true`);
    await waitFor(`document.querySelectorAll('.message--assistant').length >= 1`, 8000, '空库提问助手消息');
    await waitFor(`document.querySelectorAll('.message--assistant').length >= 1 && document.querySelector('#sendBtn').classList.contains('is-stop') === false && document.querySelectorAll('.message--assistant .msg-actions').length >= 1`, 20000, '空库回答完成');
    await sleep(450);
    const noRes = await evalJS(`(() => { const m = document.querySelector('.message--assistant'); return { noResultBox: !!m.querySelector('.no-result'), text: m.querySelector('.md-body').innerText, cards: m.querySelectorAll('.citation-card').length }; })()`);
    log('NO RESULT: ' + JSON.stringify({ ...noRes, text: noRes.text.slice(0, 120) }));
    check('空知识库提问时友好提示未找到且不给出引用', noRes.noResultBox && noRes.cards === 0 && /没有找到|未找到|没有与/.test(noRes.text), noRes.text.slice(0, 100));
    await shot('19-no-result.png');

    // 删除临时知识库
    await evalJS(`document.querySelector('#kbMoreBtn').click(); true`);
    await waitFor(`document.querySelector('#kbActionsPopover').hidden === false`, 5000, '知识库操作菜单');
    await sleep(300);
    await shot('20-kb-menu.png');
    await evalJS(`document.querySelector('#kbActionsPopover [data-kb-action="delete"]').click(); true`);
    await waitFor(`document.querySelector('#deleteKbModal').hidden === false`, 5000, '删除知识库确认框');
    await sleep(400);
    await shot('21-delete-kb-confirm.png');
    await evalJS(`document.querySelector('#deleteKbConfirmBtn').click(); true`);
    await waitFor(`document.querySelector('#deleteKbModal').hidden === true`, 10000, '删除知识库完成');
    await waitFor(`document.querySelector('#kbPickerName').textContent.trim() === '默认知识库'`, 10000, '回落到默认知识库');
    await sleep(800);
    const kbsAfter = await api('GET', '/api/kbs');
    check('删除临时知识库后仅剩默认知识库（含 3 篇种子）', kbsAfter.json.items.length === 1 && kbsAfter.json.items[0].id === 'kb_default' && kbsAfter.json.items[0].doc_count === 3, JSON.stringify(kbsAfter.json.items.map(k => [k.name, k.doc_count, k.chunk_count])));
    await shot('22-back-to-default.png');

    // 12) 控制台错误检查
    check('浏览器控制台无运行时错误', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 400));

  } finally {
    if (cdp) cdp.close();
    try { spawnSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
    await sleep(500);
  }
}

main().then(() => {
  report.finishedAt = new Date().toISOString();
  report.total = report.steps.length;
  report.passed = report.steps.filter(s => s.ok).length;
  fs.writeFileSync(path.join(TMP, 'e2e_report.json'), JSON.stringify(report, null, 2), 'utf8');
  log(`\n汇总：PASS ${report.passed} / FAIL ${report.failed} / 总计 ${report.total}`);
  log('截图目录: ' + SHOTS);
  log('报告: ' + path.join(TMP, 'e2e_report.json'));
  process.exit(report.failed > 0 ? 1 : 0);
}).catch((err) => {
  report.fatal = String(err && err.stack ? err.stack : err);
  report.finishedAt = new Date().toISOString();
  report.total = report.steps.length;
  report.passed = report.steps.filter(s => s.ok).length;
  fs.writeFileSync(path.join(TMP, 'e2e_report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.error('FATAL:', err && err.stack ? err.stack : err);
  log(`已执行步骤：PASS ${report.passed} / FAIL ${report.failed} / 总计 ${report.total}`);
  process.exit(2);
});
