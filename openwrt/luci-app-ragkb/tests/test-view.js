/*
 * Smoke test for luci-app-ragkb/htdocs/luci-static/resources/view/ragkb/main.js
 * Runs the real view code in a Node vm with tiny stubs for LuCI modules and
 * DOM.  It is NOT a browser test: it catches JS errors, missing ids, wrong
 * rpc payloads and state-handling mistakes before deploying to the router.
 *
 * Usage:  node projects/rag-kb/openwrt/luci-app-ragkb/tests/test-view.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const VIEW = path.join(__dirname, '..', 'htdocs', 'luci-static', 'resources', 'view', 'ragkb', 'main.js');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('[PASS] ' + name); }
  else { failed++; console.log('[FAIL] ' + name + (detail !== undefined ? ' — ' + String(detail).slice(0, 320) : '')); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// ---- tiny DOM --------------------------------------------------------------
function makeNode(tag) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [], listeners: {}, style: {}, _attrs: {}, _ownText: '',
    disabled: false, checked: false, value: '', href: '', placeholder: '', className: '', id: '', type: ''
  };
  node.appendChild = function (c) {
    node.children.push(c);
    if (c && typeof c === 'object') c.parentNode = node;
    return c;
  };
  node.removeChild = function (c) {
    const i = node.children.indexOf(c);
    if (i >= 0) node.children.splice(i, 1);
    return c;
  };
  node.replaceChildren = function () {
    node.children = [];
    node._ownText = '';
    for (const c of arguments) node.appendChild(c);
  };
  node.setAttribute = function (k, v) {
    node._attrs[k] = String(v);
    if (k === 'class') node.className = String(v);
    if (k === 'id') node.id = String(v);
    if (k === 'value') node.value = String(v);
  };
  node.removeAttribute = function (k) {
    delete node._attrs[k];
    if (k === 'href') node.href = '';
    if (k === 'class') node.className = '';
    if (k === 'id') node.id = '';
  };
  node.getAttribute = function (k) { return node._attrs[k] !== undefined ? node._attrs[k] : null; };
  node.addEventListener = function (type, fn) { (node.listeners[type] = node.listeners[type] || []).push(fn); };
  node.click = function () {
    for (const fn of (node.listeners.click || [])) fn.call(node, { target: node, preventDefault() {}, stopPropagation() {} });
  };
  node.setValue = function (v) {
    node.value = String(v);
    for (const fn of (node.listeners.input || [])) fn.call(node, { target: node });
    for (const fn of (node.listeners.change || [])) fn.call(node, { target: node });
  };
  Object.defineProperty(node, 'firstChild', { get() { return node.children[0] || null; } });
  Object.defineProperty(node, 'textContent', {
    get() {
      if (node.children.length === 0) return node._ownText;
      return node.children.map(c => typeof c === 'string' ? c : c.textContent).join('');
    },
    set(v) { node.children = []; node._ownText = String(v); }
  });
  return node;
}

function appendChildren(node, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) { appendChildren(node, c); continue; }
    node.appendChild(typeof c === 'object' ? c : String(c));
  }
}

function E(tag, attrs) {
  const node = makeNode(tag);
  if (attrs && typeof attrs === 'object') {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (typeof v === 'function') {
        node.addEventListener(k, v);
      } else if (k === 'class') {
        node.className = String(v); node._attrs.class = String(v);
      } else if (k === 'style' && v && typeof v === 'object') {
        Object.assign(node.style, v);
      } else if (k === 'value') {
        node.value = String(v); node._attrs.value = String(v);
      } else if (k === 'checked') {
        node.checked = Boolean(v);
      } else if (k === 'disabled') {
        node.disabled = Boolean(v);
      } else if (v !== undefined && v !== null) {
        node._attrs[k] = String(v);
        if (k === 'id') node.id = String(v);
        if (k === 'type') node.type = String(v);
        if (k === 'href') node.href = String(v);
        if (k === 'placeholder') node.placeholder = String(v);
      }
    }
  }
  appendChildren(node, Array.prototype.slice.call(arguments, 2));
  return node;
}

function findAll(node, pred, acc) {
  acc = acc || [];
  if (!node || typeof node !== 'object') return acc;
  if (pred(node)) acc.push(node);
  for (const c of (node.children || [])) findAll(c, pred, acc);
  return acc;
}
function byId(root, id) { return findAll(root, n => n.id === id)[0] || null; }
function byClass(root, cls) { return findAll(root, n => String(n.className || '').split(/\s+/).includes(cls)); }

// ---- LuCI + rpcd stubs -----------------------------------------------------
const notes = [];
const calls = [];
let pollFn = null, pollInterval = null;

const mock = {
  running: true,
  cfg: {
    host: '0.0.0.0', port: '18760', app_dir: '/mnt/sda1/rag-kb', data_dir: '/mnt/sda1/rag-kb-data',
    python: '/usr/bin/python3', seed: '1', wait_mount: '20', log_file: '/var/log/ragkb.log'
  },
  enabled: true,
  logLines: ['2026-12-26 20:00:00 知渊后端已启动：http://127.0.0.1:18760', 'GET /api/health 200'],
  settings: {
    llm: { base_url: 'https://api.deepseek.com/v1', api_key_set: true, api_key_masked: 'sk-***abcd', model: 'deepseek-chat', temperature: 0.2, timeout_sec: 120 },
    retrieval: { top_k: 5, chunk_size: 600, chunk_overlap: 80, min_score: 0.12 }
  }
};

const handlers = {
  status: async () => ({
    ok: true, running: mock.running, pids: mock.running ? [4321] : [], enabled: mock.enabled,
    uptime_sec: mock.running ? 3720 : 0, config: Object.assign({}, mock.cfg),
    health: mock.running ? { status: 'ok', version: '1.0.0', mode: 'extractive', model: null, llm_configured: false } : null,
    kbs: mock.running ? { items: [{ id: 'kb_default', name: '默认知识库', doc_count: 3, chunk_count: 24 }] } : null,
    data_bytes: 251658, service_exists: true
  }),
  logs: async (lines) => ({ ok: true, lines: mock.logLines.slice(-Number(lines || 200)), file: '/var/log/ragkb.log' }),
  start: async () => { mock.running = true; return { ok: true, message: '' }; },
  stop: async () => { mock.running = false; return { ok: true, message: '' }; },
  restart: async () => { mock.running = true; return { ok: true, message: '' }; },
  save_config: async (...args) => {
    const keys = ['host', 'port', 'app_dir', 'data_dir', 'python', 'seed', 'wait_mount', 'log_file'];
    keys.forEach((k, i) => { mock.cfg[k] = String(args[i]); });
    mock.enabled = args[8] === '1';
    mock.running = true;
    return { ok: true, message: '配置已保存，服务已重启', config: Object.assign({}, mock.cfg), enabled: mock.enabled };
  },
  get_settings: async () => JSON.parse(JSON.stringify(mock.settings)),
  put_settings: async (payloadStr) => {
    const p = JSON.parse(payloadStr);
    p.retrieval && Object.assign(mock.settings.retrieval, p.retrieval);
    if (p.llm) {
      if (own(p.llm, 'api_key')) {
        if (p.llm.api_key) { mock.settings.llm.api_key_set = true; mock.settings.llm.api_key_masked = 'sk-***' + String(p.llm.api_key).slice(-4); }
        else { mock.settings.llm.api_key_set = false; mock.settings.llm.api_key_masked = ''; }
      }
      ['base_url', 'model', 'temperature'].forEach(k => { if (own(p.llm, k)) mock.settings.llm[k] = p.llm[k]; });
    }
    return JSON.parse(JSON.stringify(mock.settings));
  },
  test_connection: async () => ({ ok: true, message: 'ok', latency_ms: 88, models: ['deepseek-chat'] }),
  clear_logs: async () => { mock.logLines = []; return { ok: true }; }
};

const rpc = {
  declare(desc) {
    return function () {
      const args = Array.prototype.slice.call(arguments);
      calls.push([desc.method, args]);
      const h = handlers[desc.method];
      if (!h) return Promise.reject(new Error('no stub handler for ' + desc.method));
      return Promise.resolve().then(() => h.apply(null, args));
    };
  }
};

let currentRoot = null;
const visListeners = [];
const documentStub = {
  visibilityState: 'visible',
  addEventListener(type, fn) { if (type === 'visibilitychange') visListeners.push(fn); },
  getElementById(id) { return currentRoot ? byId(currentRoot, id) : null; }
};

const sandbox = {
  view: { extend(obj) { return obj; } },
  rpc,
  ui: { addNotification(title, content, type) { notes.push({ title, text: content && content.textContent ? content.textContent : String(content), type }); } },
  poll: { add(fn, interval) { pollFn = fn; pollInterval = interval; } },
  E,
  window: { location: { hostname: '192.168.1.1', protocol: 'http:' } },
  document: documentStub,
  console, Promise, setTimeout, clearTimeout
};

function lastCall(name) {
  for (let i = calls.length - 1; i >= 0; i--) if (calls[i][0] === name) return calls[i][1];
  return null;
}
function lastNote() { return notes[notes.length - 1] || {}; }

(async function main() {
  const src = fs.readFileSync(VIEW, 'utf8');
  const ctx = vm.createContext(sandbox);
  // The module returns view.extend(...) as its completion value.
  const viewClass = await new Promise((resolve, reject) => {
    try {
      const wrapped = '(function(){ ' + src.replace(/^\s*'require [^']+';\s*$/gm, '') + ' })()';
      resolve(vm.runInContext(wrapped, ctx, { filename: 'luci-ragkb-main.js' }));
    } catch (err) { reject(err); }
  });
  check('视图模块可被加载（view.extend 返回对象）', viewClass && typeof viewClass.load === 'function' && typeof viewClass.render === 'function');

  const loaded = await viewClass.load();
  check('load() 返回 [status, logs] 两项（样式已内嵌，不再依赖外部 CSS）', Array.isArray(loaded) && loaded.length === 2, loaded && loaded.length);
  const root = viewClass.render(loaded);
  currentRoot = root;
  await sleep(30); // let refreshSettings() settle

  // ---- layout: OpenList-like title / status line / form rows ----------------
  const title = byClass(root, 'ragkb-titlebar')[0];
  check('顶部标题栏为「知渊知识库」', title && title.textContent === '知渊知识库', title && title.textContent);
  const styleTags = findAll(root, n => n.tagName === 'STYLE');
  check('页面内嵌作用域样式（不依赖 main.css 加载）', styleTags.length === 1 && /\.ragkb-page\s*\{/.test(styleTags[0].textContent) && /\.ragkb-row\s*\{/.test(styleTags[0].textContent) && /\.ragkb-btn--primary\s*\{/.test(styleTags[0].textContent));
  check('样式全部限定在 .ragkb- 前缀下', !/(^|\})\s*(body|html|input|button|label|h2|h3|a)\s*\{/m.test(styleTags[0].textContent));

  const runState = byId(root, 'ragkb-runstate');
  check('状态行显示「知渊运行中」并使用绿色运行态样式', runState.textContent === '知渊运行中' && /ragkb-runstate--running/.test(runState.className), runState.textContent + ' / ' + runState.className);
  const openLink = byId(root, 'ragkb-open-link');
  check('顶部主按钮「打开 Web 界面」指向前端页面（新标签页）',
    openLink && openLink.textContent === '打开 Web 界面 ↗' && openLink.href === 'http://192.168.1.1:18760/' && openLink.style.display !== 'none' && /ragkb-btn--primary/.test(openLink.className),
    openLink && (openLink.textContent + ' -> ' + openLink.href));
  const btnStart = byId(root, 'ragkb-btn-start'), btnStop = byId(root, 'ragkb-btn-stop'), btnRestart = byId(root, 'ragkb-btn-restart');
  check('运行中只显示 打开 Web 界面 / 重启 / 停止，隐藏启动按钮',
    btnRestart.style.display !== 'none' && btnStop.style.display !== 'none' && btnStart.style.display === 'none',
    JSON.stringify([btnRestart.style.display, btnStop.style.display, btnStart.style.display]));

  const meta = byId(root, 'ragkb-status-meta');
  const metaText = meta.textContent;
  check('状态元信息一行展示 PID / 运行时长 / 端口 / 自启 / 文档片段 / 数据占用',
    /PID 4321/.test(metaText) && /已运行 1 小时 2 分/.test(metaText) && /端口 18760/.test(metaText) && /开机自启：是/.test(metaText) && /3 篇文档 \/ 24 个片段/.test(metaText) && /数据占用 245\.8 KB/.test(metaText),
    metaText);
  const detail = byClass(root, 'ragkb-status-detail')[0];
  check('状态详情包含版本与问答模式', /版本 1\.0\.0/.test(detail.textContent) && /本地抽取式/.test(detail.textContent), detail.textContent);

  const rows = byClass(root, 'ragkb-row');
  const labels = byClass(root, 'ragkb-row-label').map(n => n.textContent);
  check('表单单行采用原生风格「左标签右输入」布局', rows.length >= 16 && byClass(root, 'ragkb-row-label').length === rows.length && labels.includes('监听地址') && labels.includes('API Base URL') && labels.includes('Top K'),
    'rows=' + rows.length + ', labels=' + labels.length);
  const hints = byClass(root, 'ragkb-row-hint').map(n => n.textContent).join(' | ');
  check('说明文字位于输入框下方（ragkb-row-hint）', /0\.0\.0\.0 表示所有网卡/.test(hints) && /仅对新导入文档生效/.test(hints), hints.slice(0, 120));

  const host = byId(root, 'ragkb-host'), port = byId(root, 'ragkb-port'), py = byId(root, 'ragkb-python');
  const appDir = byId(root, 'ragkb-app-dir'), dataDir = byId(root, 'ragkb-data-dir'), logFile = byId(root, 'ragkb-log-file');
  const waitMount = byId(root, 'ragkb-wait-mount'), enabled = byId(root, 'ragkb-enabled'), seed = byId(root, 'ragkb-seed');
  check('基本设置回显 UCI 配置',
    host.value === '0.0.0.0' && port.value === '18760' && py.value === '/usr/bin/python3' && appDir.value === '/mnt/sda1/rag-kb' && dataDir.value === '/mnt/sda1/rag-kb-data' && logFile.value === '/var/log/ragkb.log' && waitMount.value === '20',
    JSON.stringify([host.value, port.value, py.value, appDir.value, dataDir.value, logFile.value, waitMount.value]));
  check('开机自启与示例文档复选框回显', enabled.checked === true && seed.checked === true);

  const baseUrl = byId(root, 'ragkb-llm-base-url'), apiKey = byId(root, 'ragkb-llm-api-key'), model = byId(root, 'ragkb-llm-model'), temp = byId(root, 'ragkb-llm-temperature');
  const topK = byId(root, 'ragkb-retrieval-top-k'), chunkSize = byId(root, 'ragkb-retrieval-chunk-size'), overlap = byId(root, 'ragkb-retrieval-chunk-overlap'), minScore = byId(root, 'ragkb-retrieval-min-score');
  check('模型设置回显（密钥不回显明文）', baseUrl.value === 'https://api.deepseek.com/v1' && model.value === 'deepseek-chat' && temp.value === '0.2' && apiKey.value === '' && /sk-\*\*\*abcd/.test(apiKey.placeholder), JSON.stringify([baseUrl.value, model.value, temp.value, apiKey.placeholder]));
  check('检索参数回显默认值', topK.value === '5' && chunkSize.value === '600' && overlap.value === '80' && minScore.value === '0.12', JSON.stringify([topK.value, chunkSize.value, overlap.value, minScore.value]));
  const banner = byId(root, 'ragkb-settings-banner');
  check('设置加载成功后隐藏警告横幅', banner.style.display === 'none', banner.style.display);
  const clearKeyBtn = byId(root, 'ragkb-btn-clear-key');
  check('已有密钥时显示「清除已保存密钥」文字按钮', clearKeyBtn.style.display !== 'none' && clearKeyBtn.textContent === '清除已保存密钥' && /ragkb-linkbtn/.test(clearKeyBtn.className), clearKeyBtn.textContent);

  const logPre = byId(root, 'ragkb-log');
  check('日志区显示日志内容', /知渊后端已启动/.test(logPre.textContent), logPre.textContent.slice(0, 80));
  check('poll 已注册、间隔 12 秒（10–15 秒范围）且绑定 visibilitychange',
    typeof pollFn === 'function' && pollInterval === 12 && pollInterval >= 10 && pollInterval <= 15 && visListeners.length === 1,
    pollInterval + ' / listeners=' + visListeners.length);

  // ---- save settings without typing a key: api_key must be omitted ---------
  calls.length = 0;
  temp.value = '0.3';
  byId(root, 'ragkb-btn-save-settings').click();
  await sleep(30);
  let put = lastCall('put_settings');
  check('保存设置：发送 put_settings 且保留已保存密钥（不传 api_key）',
    put && typeof put[0] === 'string' && !own(JSON.parse(put[0]).llm, 'api_key') && JSON.parse(put[0]).llm.temperature === 0.3 && JSON.parse(put[0]).retrieval.top_k === 5,
    put && put[0]);
  check('保存设置成功后有提示', /设置已保存/.test(lastNote().title || ''), JSON.stringify(lastNote()));

  // ---- test connection ------------------------------------------------------
  calls.length = 0;
  byId(root, 'ragkb-btn-test').click();
  await sleep(30);
  const testCall = lastCall('test_connection');
  const testResult = byId(root, 'ragkb-test-result');
  check('测试连接：只发送已填写的非空字段（未输入新密钥时不覆盖已保存密钥）',
    testCall && JSON.stringify(JSON.parse(testCall[0])) === JSON.stringify({ llm: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' } }),
    testCall && testCall[0]);
  check('测试连接成功结果内联显示', /连接成功/.test(testResult.textContent) && /88 ms/.test(testResult.textContent) && /deepseek-chat/.test(testResult.textContent) && /ragkb-test-result--ok/.test(testResult.className), testResult.textContent);

  // ---- clear saved key ------------------------------------------------------
  clearKeyBtn.click();
  const hintAll = byClass(root, 'ragkb-row-hint').map(n => n.textContent).join(' ');
  check('点击清除密钥后提示语与按钮文案更新', /保存后将清除已保存的密钥/.test(hintAll) && clearKeyBtn.textContent === '取消清除密钥', clearKeyBtn.textContent);
  calls.length = 0;
  byId(root, 'ragkb-btn-save-settings').click();
  await sleep(30);
  put = lastCall('put_settings');
  check('清除密钥保存时 api_key 显式传空字符串', put && JSON.parse(put[0]).llm.api_key === '', put && put[0]);

  // type a new key and save: api_key must be the typed value
  const NEW_KEY = 'sk-test-' + '9876543210';
  apiKey.setValue(NEW_KEY);
  calls.length = 0;
  byId(root, 'ragkb-btn-save-settings').click();
  await sleep(30);
  put = lastCall('put_settings');
  check('输入新密钥保存时携带 api_key', put && JSON.parse(put[0]).llm.api_key === NEW_KEY, put && put[0]);
  check('保存成功后清空密钥输入框并更新脱敏占位', apiKey.value === '' && /sk-\*\*\*3210/.test(apiKey.placeholder), apiKey.placeholder);

  // ---- client-side validation ----------------------------------------------
  calls.length = 0;
  port.value = 'abc';
  byId(root, 'ragkb-btn-save-config').click();
  await sleep(10);
  check('基本设置前端校验：非法端口不发送 save_config', !lastCall('save_config') && /端口/.test(lastNote().text || ''), JSON.stringify(lastNote()));
  port.value = '18765';
  host.value = '192.168.1.1';

  // ---- save config (restarts service; wait for internal 1000ms delay) ------
  calls.length = 0;
  byId(root, 'ragkb-btn-save-config').click();
  await sleep(1250);
  const saved = lastCall('save_config');
  check('保存并应用：按 rpc 参数顺序发送全部 UCI 字段',
    saved && JSON.stringify(saved) === JSON.stringify(['192.168.1.1', '18765', '/mnt/sda1/rag-kb', '/mnt/sda1/rag-kb-data', '/usr/bin/python3', '1', '20', '/var/log/ragkb.log', '1']),
    saved && JSON.stringify(saved));
  const savedNotes = notes.map(n => n.title + ' ' + n.text).join(' | ');
  check('保存并应用后提示「已保存并应用」并刷新状态', /已保存并应用/.test(savedNotes), savedNotes);
  check('保存并应用后「打开 Web 界面」链接改用新端口', openLink.href === 'http://192.168.1.1:18765/', openLink.href);
  const detailAfterSave = byClass(root, 'ragkb-status-detail')[0];
  check('保存后状态仍为运行中', /ragkb-runstate--running/.test(runState.className) && /本地抽取式/.test(detailAfterSave.textContent), detailAfterSave.textContent);

  // ---- stop / start via buttons --------------------------------------------
  notes.length = 0;
  calls.length = 0;
  byId(root, 'ragkb-btn-stop').click();
  await sleep(550);
  check('点击停止：调用 stop rpc 并提示服务已停止', !!lastCall('stop') && notes.some(n => /服务已停止/.test(n.text)));
  check('停止后状态变为「知渊已停止」并切换为只显示「启动」',
    runState.textContent === '知渊已停止' && /ragkb-runstate--stopped/.test(runState.className) &&
    openLink.style.display === 'none' && btnStop.style.display === 'none' && btnRestart.style.display === 'none' &&
    btnStart.style.display !== 'none' && btnStart.disabled === false,
    JSON.stringify([runState.textContent, openLink.style.display, btnStop.style.display, btnStart.style.display]));
  check('停止后模型设置输入框被禁用并显示提示横幅', baseUrl.disabled === true && banner.style.display !== 'none', banner.textContent);

  calls.length = 0;
  byId(root, 'ragkb-btn-start').click();
  await sleep(1150);
  check('点击启动：调用 start rpc 并恢复运行中状态', !!lastCall('start') && runState.textContent === '知渊运行中' && /ragkb-runstate--running/.test(runState.className));
  check('启动后重新显示 打开 Web 界面 / 重启 / 停止，隐藏启动', openLink.style.display !== 'none' && btnRestart.style.display !== 'none' && btnStop.style.display !== 'none' && btnStart.style.display === 'none');
  check('启动后设置重新可编辑并隐藏横幅', baseUrl.disabled === false && banner.style.display === 'none', banner.style.display);
  await sleep(30);

  // ---- logs refresh / clear -------------------------------------------------
  calls.length = 0;
  const logSelect = byId(root, 'ragkb-log-lines');
  logSelect.value = '500';
  for (const fn of (logSelect.listeners.change || [])) fn();
  await sleep(20);
  check('切换日志行数会重新拉取日志', (lastCall('logs') || [''])[0] === '500', JSON.stringify(lastCall('logs')));

  // ---- visibility-aware polling --------------------------------------------
  calls.length = 0;
  documentStub.visibilityState = 'hidden';
  await pollFn();
  visListeners.forEach(fn => fn());
  await sleep(20);
  check('页面隐藏时 poll 不发起 status 请求（不额外启动 rpcd 进程）', calls.length === 0, JSON.stringify(calls));
  documentStub.visibilityState = 'visible';
  visListeners.forEach(fn => fn());
  await sleep(30);
  check('页面重新可见时立即刷新一次状态', calls.filter(c => c[0] === 'status').length === 1 && calls[0][0] === 'status', JSON.stringify(calls));
  calls.length = 0;
  await pollFn();
  check('页面可见时 poll 正常触发 status 刷新', calls.length === 1 && calls[0][0] === 'status', JSON.stringify(calls));

  // ---- rpc failure handling -------------------------------------------------
  const origStatus = handlers.status;
  handlers.status = async () => { throw new Error('rpcd unavailable'); };
  await pollFn();
  check('rpcd 不可用时状态行给出可读错误并隐藏控制按钮',
    runState.textContent === '无法读取状态' && /ragkb-runstate--error/.test(runState.className) && /rpcd unavailable/.test(detail.textContent) &&
    openLink.style.display === 'none' && btnStart.style.display === 'none' && btnStop.style.display === 'none' && btnRestart.style.display === 'none',
    runState.textContent + ' / ' + detail.textContent);
  handlers.status = origStatus;
  await pollFn();
  check('rpcd 恢复后状态回到运行中', runState.textContent === '知渊运行中' && /ragkb-runstate--running/.test(runState.className));

  console.log('\n汇总：PASS ' + passed + ' / FAIL ' + failed + ' / 总计 ' + (passed + failed));
  process.exit(failed > 0 ? 1 : 0);
})().catch(err => {
  console.error('FATAL:', err && err.stack ? err.stack : err);
  process.exit(2);
});
