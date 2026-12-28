/*
 * 知渊 ZHIYUAN · RAG 知识库前端
 * ------------------------------------------------------------
 * 纯原生 ES2020+，零依赖、零构建。
 * 结构：常量/工具 → 状态 → API → 通用 UI → 知识库/文档 → 问答/SSE
 *       → 引用抽屉 → 文档预览 → 设置 → 事件绑定 → 初始化。
 */
(function () {
  'use strict';

  // ═══════════════════════════════════════════════════════════
  // 1. 常量与基础工具
  // ═══════════════════════════════════════════════════════════

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_FILE_BYTES = 20 * 1024 * 1024;
  const MAX_QUESTION = 2000;
  const MAX_HISTORY = 6;
  const LS_CURRENT_KB = 'zhiyuan.currentKbId';
  const SAMPLE_HINTS = ['rag技术白皮书', '知渊使用指南', '企业知识库落地实践', '检索增强生成'];
  const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector));

  let dom = {};
  let idCounter = 0;

  function uid(prefix) {
    idCounter += 1;
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + idCounter.toString(36);
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function toInteger(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number) : fallback;
  }

  function formatNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0';
    return Math.max(0, Math.round(number)).toLocaleString('zh-CN');
  }

  function formatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return Math.round(bytes) + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10240 ? 1 : 0) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function pad2(number) {
    return String(number).padStart(2, '0');
  }

  function formatClock(timestamp) {
    const date = timestamp instanceof Date ? timestamp : new Date(timestamp || Date.now());
    if (Number.isNaN(date.getTime())) return '';
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes());
  }

  function formatDateTime(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) +
      ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
  }

  function formatElapsed(milliseconds) {
    const ms = Number(milliseconds);
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return Math.round(ms) + ' ms';
    return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' s';
  }

  function scorePercent(score) {
    const number = Number(score);
    if (!Number.isFinite(number)) return null;
    const normalized = number > 0 && number <= 1 ? number * 100 : number;
    return clamp(Math.round(normalized), 0, 100);
  }

  function normalizeText(value) {
    return String(value == null ? '' : value).replace(/\r\n?/g, '\n');
  }

  function errorMessage(error, fallback) {
    if (error && typeof error.message === 'string' && error.message.trim()) return error.message.trim();
    return fallback || '操作失败，请稍后重试。';
  }

  function streamErrorMessage(error) {
    if (!error) return '回答生成中断，请稍后重试。';
    const raw = typeof error.message === 'string' ? error.message.trim() : '';
    if (error.name === 'TypeError' || /failed to fetch|networkerror|load failed|network request failed/i.test(raw)) {
      return '无法连接到知渊服务，请确认服务已启动';
    }
    return raw || '回答生成中断，请稍后重试。';
  }

  function prefersReducedMotion() {
    try {
      return window.matchMedia(REDUCED_MOTION_QUERY).matches;
    } catch (_error) {
      return false;
    }
  }

  /** 安全创建元素：所有文本走 textContent；Markdown 正文是唯一会写入 innerHTML 的动态内容。 */
  function el(tag, attrs) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key];
        if (value == null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') {
          for (const dataKey of Object.keys(value)) {
            if (value[dataKey] != null) node.dataset[dataKey] = String(value[dataKey]);
          }
        } else if (key === 'on') {
          for (const eventName of Object.keys(value)) node.addEventListener(eventName, value[eventName]);
        } else if (key === 'hidden' || key === 'disabled' || key === 'open' || key === 'selected' || key === 'checked' || key === 'required') {
          node[key] = Boolean(value);
        } else if (key === 'value') node.value = value;
        else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
        else node.setAttribute(key, value === true ? '' : String(value));
      }
    }
    for (let i = 2; i < arguments.length; i += 1) appendChildren(node, arguments[i]);
    return node;
  }

  function appendChildren(node, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) {
      child.forEach((item) => appendChildren(node, item));
      return;
    }
    if (child instanceof Node) {
      node.appendChild(child);
      return;
    }
    node.appendChild(document.createTextNode(String(child)));
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function icon(name, extraClass) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', extraClass ? 'icon ' + extraClass : 'icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.appendChild(use);
    return svg;
  }

  function setButtonText(button, text) {
    const label = button && button.querySelector('span');
    if (label) label.textContent = text;
    else if (button) button.textContent = text;
  }

  function setButtonBusy(button, busy, busyText, idleText, idleIcon) {
    if (!button) return;
    button.disabled = Boolean(busy) || button.dataset.locked === 'true';
    button.classList.toggle('is-busy', Boolean(busy));
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (busy) {
      clearNode(button);
      button.append(icon('loader', 'icon--spin'), el('span', { text: busyText }));
    } else if (button.dataset.mode === 'busy' || idleText) {
      clearNode(button);
      if (idleIcon) button.append(icon(idleIcon));
      button.append(el('span', { text: idleText }));
    }
    button.dataset.mode = busy ? 'busy' : 'idle';
  }

  function readStorage(key) {
    try { return window.localStorage.getItem(key); } catch (_error) { return null; }
  }

  function writeStorage(key, value) {
    try {
      if (value == null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
    } catch (_error) { /* localStorage 不可用时静默降级为内存态 */ }
  }

  async function copyText(text) {
    const value = String(text == null ? '' : text);
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (_error) { /* 继续走降级方案 */ }
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.left = '-1000px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, value.length);
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch (_error) {
      return false;
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 2. 运行状态
  // ═══════════════════════════════════════════════════════════

  const state = {
    health: null,
    kbs: [],
    currentKbId: null,
    docsByKb: new Map(),       // kbId → { items, loaded, loading, error, requestId }
    uploadsByKb: new Map(),    // kbId → [{ id, name, size }]
    messagesByKb: new Map(),   // kbId → message[]
    uploadQueue: [],
    uploadRunning: false,
    settings: null,
    settingsReqId: 0,
    settingsState: { loading: false, saving: false, testing: false, loaded: false, loadError: null, clearKey: false },
    streaming: null,           // { kbId, msgId, controller, finished, finish() }
    stickToBottom: true,
    popover: null,             // 'kb' | 'actions' | null
    mobileSidebarOpen: false,
    mobileReturnFocus: null,
    modal: { id: null, returnFocus: null },
    cite: { open: false, kbId: null, msgId: null, citeNumber: null, citation: null, returnFocus: null },
    preview: { open: false, docId: null, kbId: null, title: '', tab: 'full', loading: false, error: null, doc: null, chunks: null, requestId: 0 },
    kbForm: { mode: 'create', kbId: null, saving: false },
    deleteKb: { kbId: null, saving: false },
    paste: { kbId: null, saving: false },
    deleteDoc: { kbId: null, docId: null, title: '', saving: false },
    reindexingKbId: null,
    docCache: new Map(),       // docId → chunk[]
    connecting: true,
    fatalError: null,
    booted: false
  };

  function currentKb() {
    return state.kbs.find((kb) => kb.id === state.currentKbId) || null;
  }

  function kbById(kbId) {
    return state.kbs.find((kb) => kb.id === kbId) || null;
  }

  function getDocsEntry(kbId) {
    if (!state.docsByKb.has(kbId)) {
      state.docsByKb.set(kbId, { items: [], loaded: false, loading: false, error: null, requestId: 0 });
    }
    return state.docsByKb.get(kbId);
  }

  function getUploads(kbId) {
    if (!state.uploadsByKb.has(kbId)) state.uploadsByKb.set(kbId, []);
    return state.uploadsByKb.get(kbId);
  }

  function getMessages(kbId) {
    if (!state.messagesByKb.has(kbId)) state.messagesByKb.set(kbId, []);
    return state.messagesByKb.get(kbId);
  }

  function isOffline() {
    return Boolean(state.fatalError || state.connecting);
  }

  function canUseCurrentKb() {
    return !isOffline() && Boolean(currentKb());
  }

  function topKValue() {
    const value = Number(state.settings && state.settings.retrieval && state.settings.retrieval.top_k);
    return Number.isFinite(value) && value >= 1 ? Math.round(value) : 5;
  }

  function chooseInitialKb(items) {
    const list = items || state.kbs;
    const saved = readStorage(LS_CURRENT_KB);
    return list.find((kb) => kb.id === saved) || list[0] || null;
  }

  // ═══════════════════════════════════════════════════════════
  // 3. API 层
  // ═══════════════════════════════════════════════════════════

  async function apiFetch(path, options) {
    const opts = options || {};
    const method = opts.method || 'GET';
    const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    const init = { method: method, headers: headers, signal: opts.signal };
    if (opts.body instanceof FormData) {
      init.body = opts.body;
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }

    let response;
    try {
      response = await fetch('/api' + path, init);
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      const networkError = new Error('无法连接到知渊服务，请确认服务已启动');
      networkError.code = 'NETWORK_ERROR';
      networkError.cause = error;
      throw networkError;
    }

    let data = null;
    const contentType = response.headers.get('content-type') || '';
    if (response.status !== 204) {
      if (contentType.indexOf('application/json') !== -1) {
        try { data = await response.json(); } catch (_error) { data = null; }
      } else {
        const text = await response.text();
        if (text) {
          try { data = JSON.parse(text); } catch (_error) { data = text; }
        }
      }
    }

    if (!response.ok) {
      const info = data && typeof data === 'object' && data.error && typeof data.error === 'object' ? data.error : null;
      let message = info && (info.message || info.code);
      if (!message && typeof data === 'string' && data.trim()) message = data.trim().slice(0, 240);
      if (!message) message = '请求失败（HTTP ' + response.status + '）';
      const apiError = new Error(message);
      apiError.status = response.status;
      apiError.code = info ? info.code : undefined;
      if (info && info.details !== undefined) apiError.details = info.details;
      else if (data && typeof data === 'object' && data.details !== undefined) apiError.details = data.details;
      throw apiError;
    }
    return data;
  }

  const api = {
    getHealth: () => apiFetch('/health'),
    getKbs: () => apiFetch('/kbs'),
    createKb: (payload) => apiFetch('/kbs', { method: 'POST', body: payload }),
    updateKb: (kbId, payload) => apiFetch('/kbs/' + encodeURIComponent(kbId), { method: 'PATCH', body: payload }),
    deleteKb: (kbId) => apiFetch('/kbs/' + encodeURIComponent(kbId), { method: 'DELETE' }),
    listDocuments: (kbId) => apiFetch('/kbs/' + encodeURIComponent(kbId) + '/documents'),
    createTextDocument: (kbId, payload) => apiFetch('/kbs/' + encodeURIComponent(kbId) + '/documents/text', { method: 'POST', body: payload }),
    uploadDocument: (kbId, file) => {
      const form = new FormData();
      form.append('file', file);
      return apiFetch('/kbs/' + encodeURIComponent(kbId) + '/documents/upload', { method: 'POST', body: form });
    },
    getDocument: (docId) => apiFetch('/documents/' + encodeURIComponent(docId)),
    listChunks: (docId) => apiFetch('/documents/' + encodeURIComponent(docId) + '/chunks'),
    deleteDocument: (docId) => apiFetch('/documents/' + encodeURIComponent(docId), { method: 'DELETE' }),
    reindexKb: (kbId) => apiFetch('/kbs/' + encodeURIComponent(kbId) + '/reindex', { method: 'POST' }),
    getSettings: () => apiFetch('/settings'),
    updateSettings: (payload) => apiFetch('/settings', { method: 'PUT', body: payload }),
    testSettings: (payload) => apiFetch('/settings/test', { method: 'POST', body: payload })
  };

  // ═══════════════════════════════════════════════════════════
  // 4. 通用 UI：Toast、遮罩与滚动锁、弹窗、浮层、移动侧栏
  // ═══════════════════════════════════════════════════════════

  function toast(message, type, options) {
    const region = dom.toastRegion;
    if (!region) return;
    const kind = type === 'success' || type === 'error' ? type : 'info';
    const opts = options || {};
    while (region.children.length >= 4) region.firstElementChild.remove();

    const iconName = kind === 'success' ? 'check-circle' : kind === 'error' ? 'alert-circle' : 'info';
    const messageNode = el('div', { class: 'toast-message', text: String(message || '') });
    const closeButton = el('button', { class: 'toast-close', type: 'button', 'aria-label': '关闭通知', title: '关闭通知' }, icon('x'));
    const node = el('div', { class: 'toast toast--' + kind, role: kind === 'error' ? 'alert' : 'status' },
      icon(iconName, 'toast-icon'), messageNode, closeButton);
    region.appendChild(node);

    let timer = null;
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      if (timer) window.clearTimeout(timer);
      node.classList.add('is-leaving');
      let done = false;
      const finalize = () => { if (done) return; done = true; if (node.parentNode) node.remove(); };
      node.addEventListener('animationend', finalize, { once: true });
      window.setTimeout(finalize, 280);
    };
    closeButton.addEventListener('click', remove);
    const duration = typeof opts.duration === 'number' ? opts.duration : (kind === 'error' ? 6500 : kind === 'success' ? 3600 : 4200);
    timer = window.setTimeout(remove, duration);
    node.addEventListener('mouseenter', () => { if (timer) window.clearTimeout(timer); timer = null; });
    node.addEventListener('mouseleave', () => { if (!removed && !timer) timer = window.setTimeout(remove, 2000); });
  }

  function syncScrollLock() {
    const locked = Boolean(state.modal.id || state.cite.open || state.mobileSidebarOpen);
    document.body.classList.toggle('overlay-open', locked);
    document.body.style.overflow = locked ? 'hidden' : '';
  }

  function getFocusable(container) {
    if (!container) return [];
    const selector = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
    return $$(selector, container).filter((node) => {
      if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
      if (node.closest('[hidden]')) return false;
      if (node.tabIndex < 0) return false;
      return node.getClientRects().length > 0;
    });
  }

  function focusFirst(container, preferred) {
    const target = preferred || getFocusable(container)[0] || container;
    if (!target || typeof target.focus !== 'function') return;
    window.requestAnimationFrame(() => {
      try { target.focus({ preventScroll: true }); } catch (_error) { try { target.focus(); } catch (_e) { /* ignore */ } }
    });
  }

  function openModal(id, options) {
    const opts = options || {};
    const layer = document.getElementById(id);
    if (!layer) return;
    closePopovers();
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const returnFocus = opts.returnFocus !== undefined ? opts.returnFocus : active;
    if (state.modal.id && state.modal.id !== id) closeModal({ restoreFocus: false });
    state.modal = { id: id, returnFocus: returnFocus && returnFocus.isConnected ? returnFocus : null };
    $$('.modal-layer').forEach((item) => { item.hidden = item !== layer; });
    layer.hidden = false;
    syncScrollLock();
    const preferred = opts.initialFocus || layer.querySelector('[data-autofocus]');
    focusFirst(layer.querySelector('.modal-card') || layer, preferred || layer.querySelector('.modal-card'));
  }

  function closeModal(options) {
    const opts = options || {};
    const modal = state.modal;
    if (!modal || !modal.id) return;
    const layer = document.getElementById(modal.id);
    if (layer) layer.hidden = true;
    if (modal.id === 'settingsModal') {
      state.settingsReqId += 1;
    }
    if (modal.id === 'docPreviewModal') {
      state.preview.open = false;
      state.preview.requestId += 1;
    }
    state.modal = { id: null, returnFocus: null };
    syncScrollLock();
    if (opts.restoreFocus !== false && modal.returnFocus && modal.returnFocus.isConnected) {
      window.requestAnimationFrame(() => {
        try { modal.returnFocus.focus({ preventScroll: true }); } catch (_error) { /* ignore */ }
      });
    }
  }

  function closePopovers(options) {
    const opts = options || {};
    const which = state.popover;
    const wasKb = which === 'kb';
    state.popover = null;
    if (dom.kbPopover) dom.kbPopover.hidden = true;
    if (dom.kbActionsPopover) dom.kbActionsPopover.hidden = true;
    if (dom.kbPickerBtn) dom.kbPickerBtn.setAttribute('aria-expanded', 'false');
    if (dom.kbMoreBtn) dom.kbMoreBtn.setAttribute('aria-expanded', 'false');
    if (opts.restoreFocus && which) {
      const trigger = wasKb ? dom.kbPickerBtn : dom.kbMoreBtn;
      if (trigger && !trigger.disabled) {
        window.requestAnimationFrame(() => { try { trigger.focus({ preventScroll: true }); } catch (_error) { /* ignore */ } });
      }
    }
  }

  function togglePopover(which) {
    if (state.popover === which) {
      closePopovers({ restoreFocus: true });
      return;
    }
    if (which === 'kb') {
      if (!canUseCurrentKb()) return;
      closePopovers();
      state.popover = 'kb';
      renderKbList();
      dom.kbPopover.hidden = false;
      dom.kbPickerBtn.setAttribute('aria-expanded', 'true');
      const selected = dom.kbList.querySelector('.kb-option.is-selected') || dom.kbList.querySelector('.kb-option');
      if (selected) window.requestAnimationFrame(() => { try { selected.focus({ preventScroll: true }); } catch (_error) { /* ignore */ } });
    } else if (which === 'actions') {
      if (!canUseCurrentKb() || state.reindexingKbId) return;
      closePopovers();
      state.popover = 'actions';
      dom.kbActionsPopover.hidden = false;
      dom.kbMoreBtn.setAttribute('aria-expanded', 'true');
      const first = dom.kbActionsPopover.querySelector('.menu-item');
      if (first) window.requestAnimationFrame(() => { try { first.focus({ preventScroll: true }); } catch (_error) { /* ignore */ } });
    }
  }

  function setMobileSidebar(open, options) {
    const opts = options || {};
    if (open && window.innerWidth > 980) return;
    const next = Boolean(open);
    if (next === state.mobileSidebarOpen) {
      if (!next && opts.restoreFocus && dom.menuToggleBtn) dom.menuToggleBtn.focus({ preventScroll: true });
      return;
    }
    if (next) {
      state.mobileReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      closePopovers();
    }
    state.mobileSidebarOpen = next;
    dom.app.classList.toggle('is-sidebar-open', next);
    dom.sidebarOverlay.hidden = !next;
    dom.menuToggleBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    syncScrollLock();
    if (next) {
      focusFirst(dom.sidebar, dom.closeSidebarBtn);
    } else if (opts.restoreFocus !== false) {
      const target = state.mobileReturnFocus && state.mobileReturnFocus.isConnected ? state.mobileReturnFocus : dom.menuToggleBtn;
      window.requestAnimationFrame(() => { try { target.focus({ preventScroll: true }); } catch (_error) { /* ignore */ } });
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 5. 模式徽标、知识库选择器与文档列表
  // ═══════════════════════════════════════════════════════════

  function renderTopK() {
    if (!dom.topKTag) return;
    dom.topKTag.textContent = 'Top K · ' + topKValue();
    dom.topKTag.title = '每次检索参与回答的片段数：' + topKValue();
  }

  function renderMode() {
    const health = state.health;
    dom.modeDot.className = 'mode-dot';
    if (state.connecting) {
      dom.modeDot.classList.add('is-local');
      dom.modeText.textContent = '正在连接…';
      dom.modeSub.textContent = '检查本地服务';
      dom.modeCard.title = '正在连接知渊服务';
      return;
    }
    if (state.fatalError || !health) {
      dom.modeDot.classList.add('is-error');
      dom.modeText.textContent = '服务未连接';
      dom.modeSub.textContent = '请确认知渊服务已启动';
      dom.modeCard.title = state.fatalError || '服务未连接';
      return;
    }
    if (health.llm_configured && health.mode === 'llm') {
      dom.modeDot.classList.add('is-llm');
      dom.modeText.textContent = health.model || '已配置模型';
      dom.modeSub.textContent = '模型服务 · 归纳回答';
      dom.modeCard.title = '当前使用模型服务：' + (health.model || '已配置模型');
    } else {
      dom.modeDot.classList.add('is-local');
      dom.modeText.textContent = '本地检索模式';
      dom.modeSub.textContent = '无需联网 · 抽取式回答';
      dom.modeCard.title = '尚未配置大模型，使用本地抽取式回答';
    }
  }

  function renderKbChrome() {
    const kb = currentKb();
    const offline = isOffline();
    renderTopK();

    if (dom.brandNewKbBtn) dom.brandNewKbBtn.disabled = offline;
    if (dom.newKbPopoverBtn) dom.newKbPopoverBtn.disabled = offline;
    if (dom.openSettingsBtn) dom.openSettingsBtn.disabled = offline;
    if (dom.pickFilesBtn) dom.pickFilesBtn.disabled = offline || !kb;
    if (dom.pasteTextBtn) dom.pasteTextBtn.disabled = offline || !kb;

    if (dom.kbPickerBtn) dom.kbPickerBtn.disabled = offline || !kb;
    if (dom.kbMoreBtn) dom.kbMoreBtn.disabled = offline || !kb || Boolean(state.reindexingKbId);
    if (dom.dropZone) {
      dom.dropZone.classList.toggle('is-disabled', offline || !kb);
      dom.dropZone.setAttribute('aria-disabled', offline || !kb ? 'true' : 'false');
    }
    if (dom.refreshDocsBtn) dom.refreshDocsBtn.disabled = offline || !kb;
    if (dom.questionInput) dom.questionInput.disabled = offline || !kb;

    const reindexing = Boolean(kb && state.reindexingKbId === kb.id);
    if (dom.reindexIndicator) dom.reindexIndicator.hidden = !reindexing;
    if (dom.kbCard) dom.kbCard.classList.toggle('is-reindexing', reindexing);

    if (offline) {
      dom.kbPickerName.textContent = state.connecting ? '正在载入…' : '服务暂不可用';
      dom.kbPickerDesc.textContent = state.connecting ? '正在读取知识库' : '请确认本地知渊服务已启动';
      dom.kbPickerStats.textContent = '—';
      dom.chatKbName.textContent = '知渊';
      dom.chatKbStats.textContent = '—';
      return;
    }
    if (!kb) {
      dom.kbPickerName.textContent = '还没有知识库';
      dom.kbPickerDesc.textContent = '点击右上角「＋」新建一个知识库';
      dom.kbPickerStats.textContent = '0 篇文档 · 0 个片段';
      dom.chatKbName.textContent = '知渊';
      dom.chatKbStats.textContent = '尚未创建知识库';
      return;
    }

    const statsText = formatNumber(kb.doc_count) + ' 篇文档 · ' + formatNumber(kb.chunk_count) + ' 个片段';
    dom.kbPickerName.textContent = kb.name || '未命名知识库';
    dom.kbPickerName.title = kb.name || '';
    dom.kbPickerDesc.textContent = (kb.description && kb.description.trim()) ? kb.description.trim() : '暂无简介 · 从「⋯」中编辑';
    dom.kbPickerDesc.title = kb.description || '';
    dom.kbPickerStats.textContent = statsText;
    dom.chatKbName.textContent = kb.name || '未命名知识库';
    dom.chatKbName.title = kb.name || '';
    dom.chatKbStats.textContent = statsText;
  }

  function renderKbList() {
    if (!dom.kbList) return;
    clearNode(dom.kbList);
    dom.kbPopoverCount.textContent = state.kbs.length + ' 个';
    if (!state.kbs.length) {
      dom.kbList.appendChild(el('div', { class: 'kb-option-empty', text: '还没有知识库，点击下方新建一个吧。' }));
      return;
    }
    state.kbs.forEach((kb) => {
      const selected = kb.id === state.currentKbId;
      const button = el('button', {
        class: 'kb-option' + (selected ? ' is-selected' : ''),
        type: 'button',
        role: 'option',
        'aria-selected': selected ? 'true' : 'false',
        dataset: { kbId: kb.id },
        title: kb.description || kb.name || ''
      },
        el('span', { class: 'kb-option-icon' }, icon('stack')),
        el('span', { class: 'kb-option-text' },
          el('span', { class: 'kb-option-name', text: kb.name || '未命名知识库' }),
          el('span', { class: 'kb-option-meta', text: formatNumber(kb.doc_count) + ' 篇文档 · ' + formatNumber(kb.chunk_count) + ' 个片段' })
        ),
        el('span', { class: 'kb-option-check', 'aria-hidden': 'true' }, icon('check'))
      );
      dom.kbList.appendChild(button);
    });
  }

  function docTypeInfo(doc) {
    const raw = String((doc && doc.source_type) || '').toLowerCase();
    const filename = String((doc && (doc.filename || doc.title)) || '');
    const dot = filename.lastIndexOf('.');
    const ext = dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
    const map = {
      md: ['MD', 'md'], markdown: ['MD', 'md'],
      txt: ['TXT', 'txt'], rst: ['TXT', 'txt'], log: ['TXT', 'txt'],
      html: ['HTML', 'html'], htm: ['HTML', 'html'],
      docx: ['DOCX', 'docx'], pdf: ['PDF', 'pdf'], csv: ['CSV', 'csv'], json: ['JSON', 'json']
    };
    if (raw === 'paste' || raw === 'pasted' || raw === 'manual' || raw === 'clipboard') return { label: 'PASTE', cls: 'paste' };
    if (map[ext]) return { label: map[ext][0], cls: map[ext][1] };
    if (map[raw]) return { label: map[raw][0], cls: map[raw][1] };
    if (raw === 'text') return { label: 'TXT', cls: 'txt' };
    return { label: 'FILE', cls: 'file' };
  }

  function sourceTypeLabel(doc) {
    const raw = String((doc && doc.source_type) || '').toLowerCase();
    const labels = {
      paste: '粘贴文本', pasted: '粘贴文本', manual: '粘贴文本', clipboard: '粘贴文本',
      upload: '上传文件', text: '纯文本', markdown: 'Markdown', html: 'HTML', pdf: 'PDF', docx: 'DOCX', csv: 'CSV', json: 'JSON'
    };
    return labels[raw] || (raw ? raw : docTypeInfo(doc).label);
  }

  function isDocFailed(doc) {
    const status = String((doc && doc.status) || '').toLowerCase();
    return status === 'failed' || status === 'error' || status === 'parse_failed' || Boolean(doc && doc.error);
  }

  function buildEmptyDocsState() {
    const template = document.getElementById('docEmptyTemplate');
    const art = template && template.content
      ? template.content.cloneNode(true)
      : el('span', { class: 'doc-empty-art', 'aria-hidden': 'true' });
    return el('div', { class: 'doc-empty' },
      art,
      el('p', { class: 'doc-empty-title', text: '还没有文档，把第一份资料放进来吧' }),
      el('p', { class: 'doc-empty-sub', text: '拖拽、上传文件，或直接粘贴一段文字' })
    );
  }

  function buildDocItem(doc) {
    const title = String(doc.title || doc.filename || '未命名文档');
    const info = docTypeInfo(doc);
    const failed = isDocFailed(doc);
    const metaText = failed
      ? '解析失败' + (doc.error ? ' · ' + String(doc.error) : '')
      : formatNumber(doc.chunk_count) + ' 个片段 · ' + formatNumber(doc.char_count) + ' 字';
    const badgeClass = 'doc-type doc-type--' + info.cls + (info.label.length > 4 ? ' doc-type--wide' : '');
    return el('div', { class: 'doc-item', dataset: { docId: doc.id } },
      el('button', {
        class: 'doc-main',
        type: 'button',
        dataset: { docOpen: doc.id },
        'aria-label': '预览文档：' + title,
        title: title
      },
        el('span', { class: badgeClass, 'aria-hidden': 'true', text: info.label }),
        el('span', { class: 'doc-text' },
          el('span', { class: 'doc-title', text: title }),
          el('span', { class: 'doc-meta' + (failed ? ' is-error' : ''), text: metaText, title: metaText })
        )
      ),
      el('button', {
        class: 'doc-delete',
        type: 'button',
        dataset: { docDelete: doc.id },
        'aria-label': '删除文档：' + title,
        title: '删除文档'
      }, icon('trash'))
    );
  }

  function buildUploadItem(upload) {
    const info = docTypeInfo({ filename: upload.name });
    const badgeClass = 'doc-type doc-type--' + info.cls + (info.label.length > 4 ? ' doc-type--wide' : '');
    const dots = el('span', { class: 'doc-upload-dots', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'));
    return el('div', { class: 'doc-item doc-item--uploading', role: 'status', 'aria-label': '正在解析 ' + upload.name },
      el('div', { class: 'doc-main' },
        el('span', { class: badgeClass, 'aria-hidden': 'true', text: info.label }),
        el('span', { class: 'doc-text' },
          el('span', { class: 'doc-title', text: upload.name, title: upload.name }),
          el('span', { class: 'doc-meta' }, '解析中', dots)
        )
      )
    );
  }

  function renderDocList() {
    if (!dom.docList) return;
    const kb = currentKb();
    const kbId = kb ? kb.id : null;
    const entry = kbId ? getDocsEntry(kbId) : null;
    const uploads = kbId ? getUploads(kbId) : [];
    const refreshIcon = dom.refreshDocsBtn ? dom.refreshDocsBtn.querySelector('.icon') : null;
    clearNode(dom.docList);

    if (dom.refreshDocsBtn) {
      dom.refreshDocsBtn.disabled = isOffline() || !kb || Boolean(entry && entry.loading);
      if (refreshIcon) refreshIcon.classList.toggle('icon--spin', Boolean(entry && entry.loading));
    }
    dom.docCount.textContent = String(entry && entry.loaded ? entry.items.length + uploads.length : uploads.length);
    dom.docList.setAttribute('aria-busy', entry && (entry.loading || uploads.length > 0) ? 'true' : 'false');

    if (isOffline()) {
      dom.docCount.textContent = '0';
      const box = el('div', { class: 'doc-state' }, icon(state.connecting ? 'loader' : 'alert-circle'));
      if (state.connecting) {
        box.firstChild.classList.add('icon--spin');
        box.append(el('p', { text: '正在读取文档列表…' }));
      } else {
        box.append(el('p', { text: '暂时无法读取文档，请确认服务已启动。' }));
        const retry = el('button', { class: 'btn btn--soft btn--sm', type: 'button', dataset: { docRetry: '1' } }, icon('refresh'), el('span', { text: '重试' }));
        box.append(retry);
      }
      dom.docList.appendChild(box);
      return;
    }
    if (!entry) {
      dom.docList.appendChild(buildEmptyDocsState());
      return;
    }

    if (entry.loading && !entry.loaded) {
      for (let i = 0; i < 4; i += 1) {
        dom.docList.appendChild(el('div', { class: 'doc-skeleton', 'aria-hidden': 'true' },
          el('div', { class: 'skeleton skeleton--avatar' }),
          el('div', { class: 'doc-skeleton-lines' },
            el('div', { class: 'skeleton skeleton--line', style: { width: [86, 72, 80, 64][i] + '%' } }),
            el('div', { class: 'skeleton skeleton--line skeleton--line-short', style: { width: [42, 50, 38, 46][i] + '%' } })
          )
        ));
      }
      return;
    }

    if (entry.error && !entry.loaded) {
      dom.docList.appendChild(el('div', { class: 'doc-state' },
        icon('alert-circle'),
        el('p', { text: entry.error }),
        el('button', { class: 'btn btn--soft btn--sm', type: 'button', dataset: { docRetry: '1' } }, icon('refresh'), el('span', { text: '重试' }))
      ));
      return;
    }

    uploads.forEach((upload) => dom.docList.appendChild(buildUploadItem(upload)));

    if (entry.error && entry.loaded) {
      dom.docList.appendChild(el('div', { class: 'doc-state', style: { padding: '8px 8px 10px' } },
        icon('alert-circle'),
        el('p', { text: '文档列表刷新失败：' + entry.error }),
        el('button', { class: 'btn btn--soft btn--sm', type: 'button', dataset: { docRetry: '1' } }, icon('refresh'), el('span', { text: '重试' }))
      ));
    }

    if (!entry.items.length && !uploads.length) {
      dom.docList.appendChild(buildEmptyDocsState());
      return;
    }
    entry.items.forEach((doc) => dom.docList.appendChild(buildDocItem(doc)));
  }

  async function loadDocs(kbId, options) {
    const opts = options || {};
    if (!kbId) return;
    const entry = getDocsEntry(kbId);
    const requestId = entry.requestId + 1;
    entry.requestId = requestId;
    entry.loading = true;
    entry.error = null;
    if (state.currentKbId === kbId) renderDocList();
    try {
      const result = await api.listDocuments(kbId);
      if (requestId !== entry.requestId) return;
      entry.items = result && Array.isArray(result.items) ? result.items : [];
      entry.loaded = true;
      entry.error = null;
    } catch (error) {
      if (requestId !== entry.requestId) return;
      entry.error = errorMessage(error, '文档列表加载失败，请稍后重试。');
      if (!opts.silent && state.currentKbId === kbId) toast(entry.error, 'error');
    } finally {
      if (requestId === entry.requestId) {
        entry.loading = false;
        if (state.currentKbId === kbId) {
          renderDocList();
          if (getMessages(kbId).length === 0) renderChat();
        }
      }
    }
  }

  async function refreshKbs(options) {
    const opts = options || {};
    try {
      const result = await api.getKbs();
      const items = result && Array.isArray(result.items) ? result.items : [];
      state.kbs = items;
      if (state.currentKbId && !kbById(state.currentKbId)) {
        const next = chooseInitialKb(items);
        if (next) {
          await selectKb(next.id, { force: true });
          return items;
        }
        state.currentKbId = null;
        writeStorage(LS_CURRENT_KB, null);
      }
      renderKbChrome();
      if (state.popover === 'kb') renderKbList();
      return items;
    } catch (error) {
      if (!opts.silent) toast(errorMessage(error, '刷新知识库列表失败，请稍后重试。'), 'error');
      return null;
    }
  }

  function closeCitation(options) {
    const opts = options || {};
    if (!state.cite.open) return;
    const returnFocus = state.cite.returnFocus;
    state.cite = { open: false, kbId: null, msgId: null, citeNumber: null, citation: null, returnFocus: null };
    dom.citeOverlay.hidden = true;
    dom.citeDrawer.hidden = true;
    syncScrollLock();
    if (opts.restoreFocus !== false && returnFocus && returnFocus.isConnected) {
      window.requestAnimationFrame(() => { try { returnFocus.focus({ preventScroll: true }); } catch (_error) { /* ignore */ } });
    }
  }

  async function selectKb(kbId, options) {
    const opts = options || {};
    const kb = kbById(kbId);
    if (!kb) return;
    if (!opts.force && state.currentKbId === kbId) {
      closePopovers();
      if (opts.closeSidebar !== false) setMobileSidebar(false, { restoreFocus: false });
      return;
    }
    const fromPopover = state.popover === 'kb';
    if (state.streaming && state.streaming.kbId !== kbId) stopStream('switch');
    if (state.cite.open && state.cite.kbId !== kbId) closeCitation({ restoreFocus: false });
    closePopovers();
    state.currentKbId = kbId;
    writeStorage(LS_CURRENT_KB, kbId);
    state.stickToBottom = true;
    if (opts.closeSidebar !== false) setMobileSidebar(false, { restoreFocus: false });
    renderKbChrome();
    renderDocList();
    renderChat({ scroll: 'bottom' });
    updateComposerState();
    if (fromPopover) {
      window.requestAnimationFrame(() => {
        const target = window.innerWidth <= 980 ? dom.menuToggleBtn : dom.kbPickerBtn;
        if (target && !target.disabled) {
          try { target.focus({ preventScroll: true }); } catch (_error) { /* ignore */ }
        }
      });
    }
    const entry = getDocsEntry(kbId);
    if (!entry.loaded || opts.force) await loadDocs(kbId, { silent: opts.silent });
  }

  // ═══════════════════════════════════════════════════════════
  // 6. 欢迎态与消息流渲染
  // ═══════════════════════════════════════════════════════════

  function buildWelcome() {
    const kb = currentKb();
    const entry = kb ? getDocsEntry(kb.id) : null;
    const docs = entry && entry.loaded ? entry.items : [];
    const count = entry && entry.loaded ? docs.length : toInteger(kb && kb.doc_count, 0);
    const titles = docs.map((doc) => String(doc.title || '') + ' ' + String(doc.filename || '')).join(' ').toLowerCase();
    const isSample = SAMPLE_HINTS.some((hint) => titles.indexOf(hint.toLowerCase()) !== -1);
    let prompts;
    if (count === 0) {
      prompts = ['这个知识库能做什么？', '怎样导入第一份资料并开始提问？'];
    } else if (isSample) {
      prompts = ['什么是 RAG？', '切块大小和重叠应该怎么设置？', '未配置大模型时也能用吗？', '入职满一年有几天年假？'];
    } else {
      prompts = ['这份知识库主要讲了什么？', '帮我梳理文档中的关键要点。', '有哪些内容值得特别注意？', '能结合文档举一个实际例子吗？'];
    }

    const feature = (iconName, label) => el('span', { class: 'feature-pill' }, icon(iconName), el('span', { text: label }));
    const hero = el('div', { class: 'welcome-hero' },
      el('div', { class: 'welcome-seal-wrap' }, el('span', { class: 'seal seal--hero', 'aria-hidden': 'true' }, el('span', {}, '渊'))),
      el('div', { class: 'welcome-eyebrow', text: 'KNOWLEDGE BASE' }),
      el('h1', { class: 'welcome-title', id: 'welcomeTitle' }, '翻检你的', el('em', {}, '知识'), '之渊'),
      el('p', { class: 'welcome-slogan', text: '让每一份文档，都成为可追溯的答案。' }),
      el('p', { class: 'welcome-lead', text: '从你的资料出发，检索、摘录、归纳，并为每一句回答标注可以核对的出处。' }),
      el('div', { class: 'welcome-features', 'aria-label': '产品特性' },
        feature('quote', '引用溯源'), feature('database', '本地检索'), feature('activity', '流式回答')
      )
    );

    const wrap = el('section', { class: 'welcome', 'aria-labelledby': 'welcomeTitle' }, hero);

    if (count === 0) {
      wrap.appendChild(el('div', { class: 'welcome-empty-tip' },
        el('div', { class: 'welcome-empty-text' },
          icon('leaf'),
          el('div', {}, el('strong', { text: '知识之渊，还等着第一份资料' }), el('small', { text: '上传文件或粘贴文本，知渊会为它建立可检索的索引。' }))
        ),
        el('button', { class: 'btn btn--soft btn--sm', type: 'button', dataset: { action: 'pick-files' } }, icon('upload'), el('span', { text: '导入第一份资料' }))
      ));
    }

    const cards = prompts.map((question, index) => el('button', {
      class: 'prompt-card',
      type: 'button',
      dataset: { prompt: question },
      'aria-label': '提问：' + question
    },
      el('span', { class: 'prompt-index', 'aria-hidden': 'true', text: pad2(index + 1) }),
      el('span', { class: 'prompt-text', text: question }),
      el('span', { class: 'prompt-arrow', 'aria-hidden': 'true' }, icon('arrow-right'))
    ));

    wrap.appendChild(el('div', { class: 'prompt-section' },
      el('div', { class: 'prompt-head' }, el('span', {}, icon('leaf'), '不妨从这些问题开始')),
      el('div', { class: 'prompt-grid' }, cards)
    ));
    return wrap;
  }

  function buildFatalState() {
    if (state.connecting) {
      return el('div', { class: 'fatal-state', role: 'status' },
        el('div', { class: 'fatal-icon' }, icon('loader', 'icon--spin')),
        el('h2', { text: '正在重新连接…' }),
        el('p', { text: '请稍候，正在检查本地知渊服务。' })
      );
    }
    return el('div', { class: 'fatal-state', role: 'alert' },
      el('div', { class: 'fatal-icon' }, icon('alert-circle')),
      el('h2', { text: '无法连接到知渊服务' }),
      el('p', { text: '请确认知渊服务已启动，然后点击重试。你的文档与设置都保存在本机，不会丢失。' }),
      state.fatalError && state.fatalError !== '无法连接到知渊服务，请确认服务已启动'
        ? el('div', { class: 'fatal-detail', text: state.fatalError })
        : null,
      el('button', { class: 'btn btn--primary', type: 'button', dataset: { action: 'retry-bootstrap' } }, icon('refresh'), el('span', { text: '重试连接' }))
    );
  }

  function buildEmptyKbChat() {
    return el('div', { class: 'fatal-state' },
      el('div', { class: 'fatal-icon', style: { background: 'var(--pine-soft)', color: 'var(--pine)', borderColor: 'rgba(31,74,60,.12)' } }, icon('stack')),
      el('h2', { text: '还没有知识库' }),
      el('p', { text: '为不同主题建一个知识库，再把资料放进来，知渊就能开始为你翻检答案。' }),
      el('button', { class: 'btn btn--primary', type: 'button', dataset: { action: 'new-kb' } }, icon('plus'), el('span', { text: '新建知识库' }))
    );
  }

  function normalizeCitations(value) {
    if (!Array.isArray(value)) return [];
    return value.filter((item) => item && typeof item === 'object').map((item, index) => {
      const copy = Object.assign({}, item);
      const number = Number(copy.index);
      copy.index = Number.isFinite(number) && number > 0 ? Math.round(number) : index + 1;
      return copy;
    });
  }

  function findCitation(msg, citeNumber) {
    if (!msg || !Array.isArray(msg.citations)) return null;
    const number = Number(citeNumber);
    return msg.citations.find((item) => Number(item.index) === number) || null;
  }

  function createAssistantMessage() {
    return {
      id: uid('a'), role: 'assistant', content: '', status: 'streaming', mode: null, model: null,
      citations: [], noResult: false, elapsedMs: null, error: null, createdAt: Date.now(), el: null, rafId: null
    };
  }

  function buildThinkingLine(msg) {
    const label = msg.mode ? '正在组织答案' : '正在翻检知识库';
    return el('div', { class: 'thinking-line', role: 'status' },
      el('span', { text: label }),
      el('span', { class: 'thinking-dots', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'))
    );
  }

  function appendCaret(mdBody, wrap) {
    $$('.typing-caret', wrap).forEach((node) => node.remove());
    const caret = el('span', { class: 'typing-caret', 'aria-hidden': 'true' });
    let target = mdBody.lastElementChild;
    if (target && target.matches('ul, ol, blockquote')) target = target.lastElementChild;
    if (target && target.matches('ul, ol, blockquote')) target = target.lastElementChild;
    if (target && target.matches('p, h1, h2, h3, h4, h5, h6, li')) target.appendChild(caret);
    else if (mdBody.parentNode) mdBody.after(caret);
    else wrap.appendChild(caret);
  }

  function paintAssistantText(msg) {
    if (!msg.el || !msg.el.isConnected) return;
    const kbId = state.currentKbId;
    const bodyWrap = msg.el.querySelector('.msg-body-wrap');
    if (!bodyWrap) return;
    const mdBody = bodyWrap.querySelector('.md-body');
    if (!mdBody) return;
    if (!msg.content || !msg.content.trim()) {
      if (!bodyWrap.querySelector('.thinking-line') && msg.status === 'streaming') bodyWrap.prepend(buildThinkingLine(msg));
      return;
    }
    const thinking = bodyWrap.querySelector('.thinking-line');
    if (thinking) thinking.remove();
    mdBody.innerHTML = window.ZYMarkdown.renderMarkdown(msg.content);
    bodyWrap.classList.add('has-text');
    if (msg.status === 'streaming' && state.streaming && state.streaming.kbId === kbId && state.streaming.msgId === msg.id) {
      appendCaret(mdBody, bodyWrap);
    }
    if (state.currentKbId === kbId) followBottom();
  }

  function buildCitationCard(msg, citation) {
    const title = String(citation.doc_title || '未命名文档');
    const heading = String(citation.heading || '正文片段');
    const snippet = String(citation.snippet || citation.content || '').replace(/\s+/g, ' ').trim();
    const pct = scorePercent(citation.score);
    const seq = citation.seq != null ? citation.seq : '—';
    return el('button', {
      class: 'citation-card',
      type: 'button',
      dataset: { cite: citation.index },
      'aria-label': '查看引用 ' + citation.index + '：' + title + (pct != null ? '，相关度 ' + pct + '%' : '')
    },
      el('span', { class: 'citation-top' },
        el('span', { class: 'citation-num', text: String(citation.index) }),
        el('span', { class: 'citation-title', text: title, title: title }),
        el('span', { class: 'citation-arrow', 'aria-hidden': 'true' }, icon('arrow-right'))
      ),
      el('span', { class: 'citation-heading' }, icon('quote'), el('span', { text: heading, title: heading })),
      el('span', { class: 'citation-snippet', text: snippet || '（该片段暂无文本摘要）' }),
      el('span', { class: 'citation-foot' },
        el('span', { text: '片段 #' + seq }),
        el('span', { class: 'citation-score' },
          pct != null ? el('span', { class: 'citation-score-bar', 'aria-hidden': 'true' }, el('i', { style: { width: pct + '%' } })) : null,
          el('span', { text: pct != null ? '相关度 ' + pct + '%' : '相关度 —' })
        )
      )
    );
  }

  function isLastMessage(kbId, msgId) {
    const list = getMessages(kbId);
    return list.length > 0 && list[list.length - 1].id === msgId;
  }

  function buildAssistantParts(msg) {
    const kbId = state.currentKbId;
    const parts = [];
    let badgeText = '正在翻检资料';
    let badgeClass = 'assistant-badge--pending';
    if (msg.mode === 'llm') {
      badgeText = msg.model || '归纳回答';
      badgeClass = 'assistant-badge--llm';
    } else if (msg.mode === 'extractive') {
      badgeText = '本地摘录';
      badgeClass = 'assistant-badge--extractive';
    } else if (msg.status === 'error') {
      badgeText = '生成中断';
    }
    const head = el('div', { class: 'assistant-head' },
      el('span', { class: 'assistant-name', text: '知渊' }),
      el('span', { class: 'assistant-badge ' + badgeClass, text: badgeText, title: badgeText }),
      msg.status === 'done' && msg.elapsedMs != null ? el('span', { class: 'assistant-elapsed', text: formatElapsed(msg.elapsedMs) }) : null
    );
    parts.push(head);

    const bodyWrap = el('div', { class: 'msg-body-wrap' });
    if (msg.status === 'streaming' && (!msg.content || !msg.content.trim())) bodyWrap.appendChild(buildThinkingLine(msg));
    const mdBody = el('div', { class: 'md-body' });
    if (msg.content) mdBody.innerHTML = window.ZYMarkdown.renderMarkdown(msg.content);
    bodyWrap.appendChild(mdBody);
    parts.push(bodyWrap);

    if (msg.status === 'stopped') {
      parts.push(el('div', { class: 'status-note status-note--stopped' }, icon('stop'), el('span', { text: '已停止生成' + (msg.content ? '，以上为保留的部分内容。' : '。') })));
    } else if (msg.status === 'error') {
      parts.push(el('div', { class: 'status-note status-note--error', role: 'alert' }, icon('alert-circle'), el('span', { text: '生成中断：' + (msg.error || '请稍后重试。') })));
    }

    if (msg.noResult) {
      parts.push(el('div', { class: 'no-result' },
        icon('search'),
        el('div', {},
          el('strong', { text: '未在知识库中找到足够相关的片段' }),
          el('span', { text: '换一种更贴近原文的问法，或在设置中适当调低相关度阈值再试试。' })
        )
      ));
    }

    if (msg.citations.length > 0) {
      const count = msg.citations.length;
      parts.push(el('div', { class: 'citations' },
        el('div', { class: 'citations-head' },
          icon('quote'),
          el('span', { text: '引用来源 · ' + count }),
          el('span', { class: 'citations-head-sub', text: '点击卡片核对原文' })
        ),
        el('div', { class: 'citations-grid' }, msg.citations.map((citation) => buildCitationCard(msg, citation)))
      ));
    }

    if (msg.status !== 'streaming') {
      const actions = el('div', { class: 'msg-actions' });
      if (msg.content && msg.content.trim()) {
        actions.appendChild(el('button', {
          class: 'msg-action', type: 'button', dataset: { action: 'copy-answer', msgId: msg.id }, 'aria-label': '复制回答'
        }, icon('copy'), el('span', { text: '复制回答' })));
      }
      if (kbId && isLastMessage(kbId, msg.id)) {
        actions.appendChild(el('button', {
          class: 'msg-action', type: 'button', dataset: { action: 'regenerate', msgId: msg.id }, 'aria-label': '重新生成回答'
        }, icon('refresh'), el('span', { text: '重新生成' })));
      }
      if (actions.childNodes.length > 0) parts.push(actions);
    }
    return parts;
  }

  function rebuildAssistant(msg) {
    if (!msg || !msg.el || !msg.el.isConnected) return;
    const main = msg.el.querySelector('.assistant-main');
    if (!main) return;
    clearNode(main);
    buildAssistantParts(msg).forEach((part) => main.appendChild(part));
    if (msg.status === 'streaming' && msg.content && msg.content.trim()) {
      const bodyWrap = main.querySelector('.msg-body-wrap');
      const mdBody = main.querySelector('.md-body');
      if (bodyWrap && mdBody) appendCaret(mdBody, bodyWrap);
    }
  }

  function buildMessageEl(msg) {
    if (msg.role === 'user') {
      return el('article', { class: 'message message--user', dataset: { msgId: msg.id } },
        el('div', { class: 'message-col' },
          el('div', { class: 'user-bubble', text: msg.content }),
          el('div', { class: 'user-meta', text: formatClock(msg.createdAt) })
        )
      );
    }
    const wrap = el('article', { class: 'message message--assistant', dataset: { msgId: msg.id } });
    const avatar = el('div', { class: 'msg-avatar', 'aria-hidden': 'true' }, el('span', { class: 'seal seal--sm' }, el('span', {}, '渊')));
    const main = el('div', { class: 'assistant-main' });
    msg.el = wrap;
    buildAssistantParts(msg).forEach((part) => main.appendChild(part));
    wrap.appendChild(avatar);
    wrap.appendChild(main);
    return wrap;
  }

  function renderChat(options) {
    const opts = options || {};
    if (!dom.chatContent) return;
    clearNode(dom.chatContent);
    dom.chatContent.classList.remove('is-conversation');

    if (state.fatalError || state.connecting) {
      dom.chatContent.appendChild(buildFatalState());
      updateScrollDownButton();
      updateComposerState();
      return;
    }
    const kb = currentKb();
    if (!kb) {
      dom.chatContent.appendChild(buildEmptyKbChat());
      updateScrollDownButton();
      updateComposerState();
      return;
    }
    const msgs = getMessages(kb.id);
    if (!msgs.length) {
      dom.chatContent.appendChild(buildWelcome());
    } else {
      dom.chatContent.classList.add('is-conversation');
      const log = el('div', { class: 'messages', role: 'log', 'aria-label': '对话记录', 'aria-live': 'off' });
      msgs.forEach((msg) => log.appendChild(buildMessageEl(msg)));
      dom.chatContent.appendChild(log);
    }
    updateScrollDownButton();
    updateComposerState();
    if (opts.scroll === 'bottom') {
      state.stickToBottom = true;
      scrollToBottom('auto');
      window.requestAnimationFrame(() => { scrollToBottom('auto'); updateScrollDownButton(); });
    }
  }

  function scrollToBottom(behavior) {
    if (!dom.chatScroll) return;
    const mode = behavior === 'smooth' && !prefersReducedMotion() ? 'smooth' : 'auto';
    try { dom.chatScroll.scrollTo({ top: dom.chatScroll.scrollHeight, behavior: mode }); }
    catch (_error) { dom.chatScroll.scrollTop = dom.chatScroll.scrollHeight; }
  }

  function updateScrollDownButton() {
    if (!dom.scrollDownBtn || !dom.chatScroll) return;
    const gap = dom.chatScroll.scrollHeight - dom.chatScroll.scrollTop - dom.chatScroll.clientHeight;
    const hasConversation = dom.chatContent && dom.chatContent.classList.contains('is-conversation');
    dom.scrollDownBtn.hidden = !(hasConversation && gap > 96);
  }

  function followBottom() {
    if (state.stickToBottom) scrollToBottom('auto');
    updateScrollDownButton();
  }

  function handleChatScroll() {
    if (!dom.chatScroll) return;
    const gap = dom.chatScroll.scrollHeight - dom.chatScroll.scrollTop - dom.chatScroll.clientHeight;
    state.stickToBottom = gap < 64;
    updateScrollDownButton();
  }

  // ═══════════════════════════════════════════════════════════
  // 7. 输入区与流式问答
  // ═══════════════════════════════════════════════════════════

  function autoResizeInput() {
    const input = dom.questionInput;
    if (!input) return;
    input.style.height = 'auto';
    const styles = window.getComputedStyle(input);
    const lineHeight = parseFloat(styles.lineHeight) || 24;
    const maxHeight = parseFloat(styles.maxHeight);
    const cap = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : lineHeight * 8 + 20;
    const needed = input.scrollHeight;
    input.style.height = Math.min(needed, cap) + 'px';
    input.style.overflowY = needed > cap + 1 ? 'auto' : 'hidden';
  }

  function updateComposerState() {
    if (!dom.sendBtn) return;
    const kb = currentKb();
    const input = dom.questionInput;
    const streaming = Boolean(state.streaming);
    const length = input ? input.value.length : 0;
    const over = length > MAX_QUESTION;
    const blocked = isOffline() || !kb;
    if (input) input.disabled = blocked;
    const canSend = !streaming && !blocked && input && input.value.trim().length > 0 && !over;

    dom.sendBtn.disabled = streaming ? false : !canSend;
    dom.sendBtn.classList.toggle('is-stop', streaming);
    dom.sendBtn.setAttribute('aria-label', streaming ? '停止生成' : '发送问题');
    dom.sendBtn.title = streaming ? '停止生成' : '发送问题';
    clearNode(dom.sendBtn);
    dom.sendBtn.appendChild(icon(streaming ? 'stop' : 'arrow-up'));
    dom.composer.classList.toggle('is-invalid', over && !streaming);
    dom.composer.classList.toggle('is-streaming', streaming);
    dom.inputCount.textContent = length + ' / ' + MAX_QUESTION;
    dom.inputCount.classList.toggle('is-over', over);
    dom.inputCount.classList.toggle('is-near', !over && length >= MAX_QUESTION * 0.9);
    if (input) input.setAttribute('aria-invalid', over ? 'true' : 'false');
  }

  function buildHistory(priorMessages) {
    const turns = [];
    for (let i = 0; i < priorMessages.length; i += 1) {
      const user = priorMessages[i];
      const assistant = priorMessages[i + 1];
      if (user && user.role === 'user' && assistant && assistant.role === 'assistant' &&
          assistant.status === 'done' && typeof assistant.content === 'string' && assistant.content.trim()) {
        turns.push({ role: 'user', content: String(user.content).trim() });
        turns.push({ role: 'assistant', content: assistant.content.trim() });
        i += 1;
      }
    }
    return turns.slice(-MAX_HISTORY);
  }

  function findMessage(kbId, msgId) {
    return getMessages(kbId).find((msg) => msg.id === msgId) || null;
  }

  function stopStream(reason) {
    const stream = state.streaming;
    if (!stream) return;
    stream.abortReason = reason || 'user';
    try { stream.controller.abort(); } catch (_error) { /* ignore */ }
    if (typeof stream.finish === 'function') stream.finish('stopped');
  }

  async function runStream(kbId, msg, options) {
    const opts = options || {};
    const controller = new AbortController();
    const stream = { kbId: kbId, msgId: msg.id, controller: controller, finished: false, abortReason: null, finish: null };
    state.streaming = stream;
    updateComposerState();

    let gotAny = false;

    const finish = (status, errorText, info) => {
      if (stream.finished) return;
      stream.finished = true;
      if (msg.rafId) {
        window.cancelAnimationFrame(msg.rafId);
        msg.rafId = null;
      }
      if (status === 'done') {
        msg.status = 'done';
        const elapsed = info && Number(info.elapsed_ms);
        msg.elapsedMs = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : Math.max(0, Date.now() - msg.createdAt);
        msg.error = null;
      } else if (status === 'stopped') {
        msg.status = 'stopped';
        msg.error = null;
      } else {
        msg.status = 'error';
        msg.error = errorText || '回答生成中断，请稍后重试。';
      }
      if (state.streaming === stream) state.streaming = null;
      rebuildAssistant(msg);
      if (state.currentKbId === kbId) {
        followBottom();
        if (msg.status === 'error') toast('生成中断：' + msg.error, 'error', { duration: 7000 });
      } else if (msg.status === 'error') {
        toast('生成中断：' + msg.error, 'error', { duration: 7000 });
      }
      updateComposerState();
    };
    stream.finish = finish;

    const schedulePaint = () => {
      if (msg.rafId) return;
      msg.rafId = window.requestAnimationFrame(() => {
        msg.rafId = null;
        if (!stream.finished && state.currentKbId === kbId) paintAssistantText(msg);
      });
    };

    const emit = (name, payload) => {
      if (stream.finished) return;
      if (name === 'meta') {
        gotAny = true;
        const data = payload && typeof payload === 'object' ? payload : {};
        msg.mode = data.mode === 'llm' ? 'llm' : 'extractive';
        msg.model = typeof data.model === 'string' && data.model ? data.model : null;
        msg.citations = normalizeCitations(data.citations);
        msg.noResult = Boolean(data.no_result);
        if (state.currentKbId === kbId) {
          rebuildAssistant(msg);
          followBottom();
        }
      } else if (name === 'delta') {
        gotAny = true;
        const text = typeof payload === 'string'
          ? payload
          : (payload && typeof payload.text === 'string' ? payload.text : '');
        if (text) {
          msg.content += text;
          if (state.currentKbId === kbId) schedulePaint();
        }
      } else if (name === 'done') {
        gotAny = true;
        finish('done', null, payload && typeof payload === 'object' ? payload : {});
      } else if (name === 'error') {
        gotAny = true;
        const message = payload && typeof payload === 'object' && payload.message
          ? String(payload.message)
          : (typeof payload === 'string' && payload ? payload : '回答生成中断，请稍后重试。');
        finish('error', message);
      }
    };

    if (!window.ZYSse || typeof window.ZYSse.createParser !== 'function') {
      finish('error', '前端脚本加载不完整（sse.js），请刷新页面后重试。');
      return;
    }
    const parser = window.ZYSse.createParser({ onEvent: emit });

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
        body: JSON.stringify({
          kb_id: kbId,
          question: opts.question,
          top_k: topKValue(),
          history: Array.isArray(opts.history) ? opts.history : [],
          stream: true
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        let message = '请求失败（HTTP ' + response.status + '）';
        try {
          const contentType = response.headers.get('content-type') || '';
          if (contentType.indexOf('application/json') !== -1) {
            const data = await response.json();
            if (data && data.error && data.error.message) message = data.error.message;
          } else {
            const text = await response.text();
            if (text) {
              try {
                const data = JSON.parse(text);
                if (data && data.error && data.error.message) message = data.error.message;
              } catch (_error) {
                message = text.trim().slice(0, 300) || message;
              }
            }
          }
        } catch (_error) { /* 保留 HTTP 状态描述 */ }
        const httpError = new Error(message);
        httpError.status = response.status;
        throw httpError;
      }
      if (!response.body) throw new Error('当前浏览器不支持流式响应，请更换现代浏览器后重试。');

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) {
            parser.feed(decoder.decode());
            parser.end();
            break;
          }
          parser.feed(decoder.decode(chunk.value, { stream: true }));
          if (stream.finished) {
            try { await reader.cancel(); } catch (_error) { /* ignore */ }
            break;
          }
        }
      } finally {
        try { reader.releaseLock(); } catch (_error) { /* ignore */ }
      }

      if (!stream.finished) {
        if (controller.signal.aborted) finish('stopped');
        else if (gotAny) finish('done', null, {});
        else finish('error', '服务未返回有效回答，请稍后重试。');
      }
    } catch (error) {
      if (stream.finished) return;
      if (controller.signal.aborted || (error && error.name === 'AbortError')) {
        finish('stopped');
      } else {
        finish('error', streamErrorMessage(error));
      }
    } finally {
      if (!stream.finished) {
        if (controller.signal.aborted) finish('stopped');
        else finish('error', '回答生成中断，请稍后重试。');
      }
    }
  }

  function askQuestion(rawQuestion) {
    if (state.streaming || isOffline()) return;
    const kb = currentKb();
    if (!kb) return;
    const question = normalizeText(rawQuestion).trim();
    if (!question) return;
    if (question.length > MAX_QUESTION) {
      toast('问题不能超过 ' + MAX_QUESTION + ' 字，请精简后再发送。', 'error');
      return;
    }
    const kbId = kb.id;
    const msgs = getMessages(kbId);
    const history = buildHistory(msgs.slice());
    const userMessage = { id: uid('u'), role: 'user', content: question, createdAt: Date.now() };
    const assistantMessage = createAssistantMessage();
    msgs.push(userMessage, assistantMessage);
    if (dom.questionInput) dom.questionInput.value = '';
    autoResizeInput();
    closeCitation({ restoreFocus: false });
    renderChat({ scroll: 'bottom' });
    if (dom.questionInput && !dom.questionInput.disabled) {
      try { dom.questionInput.focus({ preventScroll: true }); } catch (_error) { /* ignore */ }
    }
    runStream(kbId, assistantMessage, { question: question, history: history });
  }

  function sendCurrentQuestion() {
    if (state.streaming) return;
    const raw = dom.questionInput ? dom.questionInput.value : '';
    const question = normalizeText(raw).trim();
    if (!question) {
      if (dom.questionInput) dom.questionInput.focus();
      return;
    }
    if (question.length > MAX_QUESTION) {
      toast('问题不能超过 ' + MAX_QUESTION + ' 字，请精简后再发送。', 'error');
      return;
    }
    if (!canUseCurrentKb()) return;
    askQuestion(question);
  }

  function regenerateMessage(kbId, msgId) {
    if (state.streaming) return;
    const msgs = getMessages(kbId);
    const index = msgs.findIndex((msg) => msg.id === msgId);
    if (index < 0 || index !== msgs.length - 1) return;
    const old = msgs[index];
    const userMessage = msgs[index - 1];
    if (!old || old.role !== 'assistant' || old.status === 'streaming' || !userMessage || userMessage.role !== 'user') return;
    const history = buildHistory(msgs.slice(0, index - 1));
    const fresh = createAssistantMessage();
    msgs[index] = fresh;
    state.stickToBottom = true;
    renderChat({ scroll: 'bottom' });
    runStream(kbId, fresh, { question: userMessage.content, history: history });
  }

  async function handleCopyCode(button) {
    const block = button.closest('.md-code');
    const code = block ? block.querySelector('pre code') : null;
    if (!code) return;
    const ok = await copyText(code.textContent || '');
    if (!ok) { toast('复制失败，请手动选择代码。', 'error'); return; }
    const original = button.textContent;
    button.textContent = '已复制';
    window.setTimeout(() => { if (button.isConnected) button.textContent = original || '复制'; }, 1500);
    toast('代码已复制', 'success', { duration: 2200 });
  }

  function handleChatContentClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const copyCodeButton = target.closest('.md-copy');
    if (copyCodeButton) {
      handleCopyCode(copyCodeButton);
      return;
    }

    const citeElement = target.closest('[data-cite]');
    if (citeElement && dom.chatContent.contains(citeElement)) {
      const msgElement = citeElement.closest('.message');
      const kbId = state.currentKbId;
      if (msgElement && kbId) {
        const msg = findMessage(kbId, msgElement.dataset.msgId);
        const number = Number(citeElement.dataset.cite);
        if (msg && Number.isFinite(number)) openCitation(msg, number);
      }
      return;
    }

    const actionElement = target.closest('[data-action]');
    if (actionElement && dom.chatContent.contains(actionElement)) {
      const action = actionElement.dataset.action;
      if (action === 'pick-files') { openFilePicker(); return; }
      if (action === 'new-kb') { openKbForm('create'); return; }
      if (action === 'retry-bootstrap') { bootstrap({ first: false }); return; }
      if (action === 'copy-answer') {
        const kbId = state.currentKbId;
        const msg = kbId ? findMessage(kbId, actionElement.dataset.msgId) : null;
        if (msg) copyAssistantAnswer(msg);
        return;
      }
      if (action === 'regenerate') {
        const kbId = state.currentKbId;
        if (kbId) regenerateMessage(kbId, actionElement.dataset.msgId);
        return;
      }
    }

    const promptCard = target.closest('.prompt-card');
    if (promptCard && dom.chatContent.contains(promptCard)) {
      askQuestion(promptCard.dataset.prompt || '');
    }
  }

  async function copyAssistantAnswer(msg) {
    if (!msg || !msg.content) return;
    const ok = await copyText(msg.content);
    if (ok) toast('回答已复制', 'success');
    else toast('复制失败，请手动选择文本后复制。', 'error');
  }

  // ═══════════════════════════════════════════════════════════
  // 8. 引用抽屉
  // ═══════════════════════════════════════════════════════════

  function renderCitationDrawer() {
    const cite = state.cite;
    clearNode(dom.citeBody);
    if (!cite.open || !cite.citation) return;
    const c = cite.citation;
    dom.citeIndexBadge.textContent = '[' + cite.citeNumber + ']';
    const title = String(c.doc_title || '未命名文档');
    const heading = String(c.heading || '正文片段');
    const content = String(c.content || c.snippet || '');
    const pct = scorePercent(c.score);
    const seq = c.seq != null ? c.seq : '—';

    const rangeChip = el('span', { class: 'cite-chip cite-chip--range' }, icon('quote'), el('span', { id: 'citeRangeText', text: '字符范围读取中…' }));
    const chips = el('div', { class: 'cite-meta-row' },
      el('span', { class: 'cite-chip' }, icon('stack'), el('span', { text: '片段 #' + seq })),
      rangeChip
    );

    const docHead = el('div', { class: 'cite-doc-head' },
      el('h3', { class: 'cite-doc-title', text: title }),
      el('div', { class: 'cite-heading-line' }, icon('book'), el('span', { text: heading })),
      chips
    );

    const scoreBox = el('div', { class: 'cite-score-box' },
      el('div', { class: 'cite-score-head' },
        el('span', { text: '相关度' }),
        el('span', { class: 'cite-score-value', text: pct != null ? pct + '%' : '—' })
      ),
      el('div', { class: 'cite-score-track', role: 'progressbar', 'aria-label': '相关度', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': pct != null ? String(pct) : '0' },
        el('div', { class: 'cite-score-fill', style: { width: (pct != null ? pct : 0) + '%' } })
      )
    );

    const quote = el('div', { class: 'cite-quote', text: content || '（该片段暂无文本内容）' });
    if (!c.content && c.snippet) quote.classList.add('cite-quote--snippet');

    dom.citeBody.appendChild(docHead);
    dom.citeBody.appendChild(scoreBox);
    dom.citeBody.appendChild(el('div', { class: 'cite-block-label', text: '原文片段' }));
    dom.citeBody.appendChild(quote);
    if (!c.content && c.snippet) dom.citeBody.appendChild(el('p', { class: 'cite-snippet-note', text: '接口仅返回了片段摘要，以上为可用的摘录内容。' }));
    if (!content) dom.citeBody.appendChild(el('p', { class: 'cite-snippet-note', text: '该引用没有可展示的文本，请尝试查看文档全文。' }));

    dom.citeViewDocBtn.disabled = !c.doc_id;
    dom.citeCopyBtn.disabled = !content;
    enrichCitationRange(c);
  }

  async function enrichCitationRange(citation) {
    const apply = (text) => {
      const node = document.getElementById('citeRangeText');
      if (node && state.cite.open && state.cite.citation === citation) node.textContent = text;
    };
    const hasInlineRange = citation.char_start != null && citation.char_end != null;
    const start = hasInlineRange ? Number(citation.char_start) : NaN;
    const end = hasInlineRange ? Number(citation.char_end) : NaN;
    if (Number.isFinite(start) && Number.isFinite(end)) {
      apply('字符范围 ' + start + ' – ' + end);
      return;
    }
    if (!citation.doc_id || !citation.chunk_id) {
      apply('字符范围未记录');
      return;
    }
    try {
      const chunks = await fetchDocChunks(citation.doc_id);
      const chunk = chunks.find((item) => item.id === citation.chunk_id);
      if (chunk && Number.isFinite(Number(chunk.char_start)) && Number.isFinite(Number(chunk.char_end)) && chunk.char_start !== null && chunk.char_end !== null) {
        apply('字符范围 ' + Number(chunk.char_start) + ' – ' + Number(chunk.char_end));
      } else {
        apply('字符范围未记录');
      }
    } catch (_error) {
      apply('字符范围暂不可用');
    }
  }

  function openCitation(msg, citeNumber) {
    const citation = findCitation(msg, citeNumber);
    if (!citation) return; // 超出该消息的引用数量时静默忽略，不报错
    const wasOpen = state.cite.open;
    const returnFocus = wasOpen ? state.cite.returnFocus : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    closePopovers();
    state.cite = {
      open: true, kbId: state.currentKbId, msgId: msg.id,
      citeNumber: Number(citeNumber), citation: citation, returnFocus: returnFocus
    };
    renderCitationDrawer();
    dom.citeOverlay.hidden = false;
    dom.citeDrawer.hidden = false;
    syncScrollLock();
    focusFirst(dom.citeDrawer, dom.citeCloseBtn);
  }

  function openDocFromCitation() {
    const cite = state.cite;
    if (!cite.open || !cite.citation) return;
    const docId = cite.citation.doc_id;
    if (!docId) return;
    const options = {
      kbId: cite.kbId || state.currentKbId,
      title: cite.citation.doc_title || '文档预览',
      returnFocus: cite.returnFocus
    };
    closeCitation({ restoreFocus: false });
    openDocPreview(docId, options);
  }

  async function copyCitationContent() {
    const cite = state.cite;
    if (!cite.open || !cite.citation) return;
    const text = cite.citation.content || cite.citation.snippet || '';
    if (!text) return;
    const ok = await copyText(text);
    if (ok) toast('片段已复制', 'success');
    else toast('复制失败，请手动选择片段文本。', 'error');
  }

  // ═══════════════════════════════════════════════════════════
  // 9. 文档缓存、预览与删除
  // ═══════════════════════════════════════════════════════════

  async function fetchDocChunks(docId, options) {
    const opts = options || {};
    if (!opts.force && state.docCache.has(docId)) return state.docCache.get(docId);
    const result = await api.listChunks(docId);
    const items = result && Array.isArray(result.items) ? result.items : [];
    state.docCache.set(docId, items);
    return items;
  }

  function setPreviewTab(tab) {
    state.preview.tab = tab === 'chunks' ? 'chunks' : 'full';
  }

  function updatePreviewTabs() {
    $$('[data-preview-tab]', dom.docPreviewModal).forEach((button) => {
      const active = button.dataset.previewTab === state.preview.tab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.tabIndex = active ? 0 : -1;
    });
  }

  function renderPreview() {
    const p = state.preview;
    clearNode(dom.docPreviewBody);
    dom.previewChunkCount.textContent = String(p.chunks ? p.chunks.length : (p.doc ? toInteger(p.doc.chunk_count, 0) : 0));
    updatePreviewTabs();

    if (p.loading) {
      const box = el('div', { class: 'preview-skeleton', 'aria-label': '正在读取文档' },
        el('div', { class: 'skeleton skeleton--preview-meta' }),
        el('div', { class: 'skeleton skeleton--preview-line' }),
        el('div', { class: 'skeleton skeleton--preview-line' }),
        el('div', { class: 'skeleton skeleton--preview-line' }),
        el('div', { class: 'skeleton skeleton--preview-line' }),
        el('div', { class: 'skeleton skeleton--preview-line' }),
        el('div', { class: 'skeleton skeleton--preview-line' })
      );
      dom.docPreviewBody.appendChild(box);
      return;
    }
    if (p.error) {
      dom.docPreviewBody.appendChild(el('div', { class: 'preview-error', role: 'alert' },
        el('div', { class: 'inline-state-icon' }, icon('alert-circle')),
        el('p', { text: '文档内容读取失败：' + p.error }),
        el('button', { class: 'btn btn--soft btn--sm', type: 'button', dataset: { previewRetry: '1' } }, icon('refresh'), el('span', { text: '重试' }))
      ));
      return;
    }
    if (!p.doc) {
      dom.docPreviewBody.appendChild(el('div', { class: 'preview-empty', text: '没有可预览的文档内容。' }));
      return;
    }
    const doc = p.doc;
    const chunks = Array.isArray(p.chunks) ? p.chunks : [];
    const info = docTypeInfo(doc);
    const metaChips = el('div', { class: 'preview-meta' },
      el('span', { class: 'meta-chip' }, icon('file'), el('span', { text: info.label + ' · ' + sourceTypeLabel(doc) })),
      el('span', { class: 'meta-chip' }, icon('quote'), el('span', { text: formatNumber(doc.char_count) + ' 字' })),
      el('span', { class: 'meta-chip' }, icon('stack'), el('span', { text: formatNumber(doc.chunk_count) + ' 个片段' })),
      el('span', { class: 'meta-chip' }, icon('paperclip'), el('span', { text: formatBytes(doc.size_bytes) })),
      el('span', { class: 'meta-chip' }, icon('clock'), el('span', { text: formatDateTime(doc.created_at) }))
    );

    if (p.tab === 'full') {
      dom.docPreviewBody.appendChild(metaChips);
      const content = typeof doc.content === 'string' ? doc.content : '';
      if (content.length > 0) dom.docPreviewBody.appendChild(el('div', { class: 'preview-text', text: content }));
      else dom.docPreviewBody.appendChild(el('div', { class: 'preview-empty', text: '这篇文档没有可显示的文本内容。' }));
      dom.docPreviewBody.scrollTop = 0;
      return;
    }

    dom.docPreviewBody.appendChild(metaChips);
    if (!chunks.length) {
      dom.docPreviewBody.appendChild(el('div', { class: 'preview-empty', text: '这篇文档还没有切块记录。' }));
      return;
    }
    const list = el('div', { class: 'chunk-list' });
    chunks.forEach((chunk, index) => {
      const heading = String(chunk.heading || '正文片段');
      const content = String(chunk.content || '');
      const start = chunk.char_start;
      const end = chunk.char_end;
      const hasRange = start != null && end != null && Number.isFinite(Number(start)) && Number.isFinite(Number(end));
      const sub = formatNumber(content.length) + ' 字符' + (hasRange ? ' · 字符 ' + Number(start) + ' – ' + Number(end) : '');
      const details = el('details', { class: 'chunk-item', open: index === 0 },
        el('summary', {},
          el('span', { class: 'chunk-seq', text: '#' + (chunk.seq != null ? chunk.seq : index + 1) }),
          el('span', { class: 'chunk-summary-main' },
            el('span', { class: 'chunk-heading', text: heading, title: heading }),
            el('span', { class: 'chunk-sub', text: sub })
          ),
          el('span', { class: 'chunk-chevron', 'aria-hidden': 'true' }, icon('chevron-right'))
        ),
        el('div', { class: 'chunk-content', text: content || '（空片段）' })
      );
      list.appendChild(details);
    });
    dom.docPreviewBody.appendChild(list);
    dom.docPreviewBody.scrollTop = 0;
  }

  async function loadDocPreview(requestId) {
    const p = state.preview;
    if (!p.open || p.requestId !== requestId) return;
    try {
      const results = await Promise.all([api.getDocument(p.docId), api.listChunks(p.docId)]);
      if (p.requestId !== requestId) return;
      const docResult = results[0];
      const chunksResult = results[1];
      p.doc = docResult && docResult.document ? docResult.document : null;
      p.chunks = chunksResult && Array.isArray(chunksResult.items) ? chunksResult.items : [];
      p.loading = false;
      p.error = null;
      if (p.doc && p.doc.id) state.docCache.set(p.doc.id, p.chunks);
      else state.docCache.set(p.docId, p.chunks);
      const title = (p.doc && p.doc.title) || p.title || '文档预览';
      p.title = title;
      dom.docPreviewTitle.textContent = title;
      dom.docPreviewTitle.title = title;
      renderPreview();
    } catch (error) {
      if (p.requestId !== requestId) return;
      p.loading = false;
      p.error = errorMessage(error, '请稍后重试。');
      renderPreview();
    }
  }

  function openDocPreview(docId, options) {
    if (!docId) return;
    const opts = options || {};
    closePopovers();
    const p = state.preview;
    p.open = true;
    p.docId = docId;
    p.kbId = opts.kbId || state.currentKbId;
    p.title = opts.title || '文档预览';
    p.tab = 'full';
    p.loading = true;
    p.error = null;
    p.doc = null;
    p.chunks = null;
    p.requestId += 1;
    const requestId = p.requestId;
    dom.docPreviewTitle.textContent = p.title;
    dom.docPreviewTitle.title = p.title;
    dom.previewChunkCount.textContent = '0';
    renderPreview();
    openModal('docPreviewModal', { returnFocus: opts.returnFocus, initialFocus: null });
    loadDocPreview(requestId);
  }

  function retryDocPreview() {
    const p = state.preview;
    if (!p.open || p.loading) return;
    p.requestId += 1;
    p.loading = true;
    p.error = null;
    renderPreview();
    loadDocPreview(p.requestId);
  }

  function openDeleteDoc(docId, kbId) {
    const entry = getDocsEntry(kbId);
    const doc = entry.items.find((item) => item.id === docId);
    if (!doc) return;
    state.deleteDoc = { kbId: kbId, docId: docId, title: String(doc.title || doc.filename || '未命名文档'), saving: false };
    dom.deleteDocName.textContent = state.deleteDoc.title;
    dom.deleteDocError.hidden = true;
    dom.deleteDocError.textContent = '';
    setButtonText(dom.deleteDocConfirmBtn, '确认删除');
    dom.deleteDocConfirmBtn.disabled = false;
    dom.deleteDocConfirmBtn.classList.remove('is-busy');
    const cancel = dom.deleteDocModal.querySelector('.modal-foot [data-modal-close]');
    openModal('deleteDocModal', { initialFocus: cancel });
  }

  async function confirmDeleteDoc() {
    const job = state.deleteDoc;
    if (!job.docId || job.saving) return;
    job.saving = true;
    dom.deleteDocError.hidden = true;
    dom.deleteDocConfirmBtn.disabled = true;
    dom.deleteDocConfirmBtn.classList.add('is-busy');
    setButtonText(dom.deleteDocConfirmBtn, '删除中…');
    try {
      await api.deleteDocument(job.docId);
      state.docCache.delete(job.docId);
      const entry = getDocsEntry(job.kbId);
      entry.items = entry.items.filter((item) => item.id !== job.docId);
      state.deleteDoc = { kbId: null, docId: null, title: '', saving: false };
      closeModal();
      toast('文档已删除', 'success');
      if (state.currentKbId === job.kbId) {
        renderDocList();
        await refreshKbs({ silent: true });
        renderKbChrome();
        renderDocList();
        if (getMessages(job.kbId).length === 0) renderChat();
      }
    } catch (error) {
      job.saving = false;
      dom.deleteDocConfirmBtn.disabled = false;
      dom.deleteDocConfirmBtn.classList.remove('is-busy');
      setButtonText(dom.deleteDocConfirmBtn, '确认删除');
      dom.deleteDocError.textContent = errorMessage(error, '删除文档失败，请稍后重试。');
      dom.deleteDocError.hidden = false;
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 10. 知识库 CRUD、上传与粘贴
  // ═══════════════════════════════════════════════════════════

  function updateKbFormCounts() {
    dom.kbNameCount.textContent = dom.kbNameInput.value.length + ' / 60';
    dom.kbDescCount.textContent = dom.kbDescInput.value.length + ' / 200';
  }

  function showKbFormError(message, field) {
    dom.kbFormError.textContent = message;
    dom.kbFormError.hidden = false;
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      try { field.focus(); } catch (_error) { /* ignore */ }
    }
  }

  function openKbForm(mode, kbId, options) {
    if (isOffline()) return;
    const opts = options || {};
    closePopovers();
    const isRename = mode === 'rename';
    const kb = isRename ? kbById(kbId) : null;
    if (isRename && !kb) return;
    state.kbForm = { mode: isRename ? 'rename' : 'create', kbId: kb ? kb.id : null, saving: false };
    dom.kbFormEyebrow.textContent = isRename ? 'EDIT KNOWLEDGE BASE' : 'NEW KNOWLEDGE BASE';
    dom.kbFormTitle.textContent = isRename ? '重命名知识库' : '新建知识库';
    dom.kbFormSubmit.dataset.locked = 'false';
    setButtonBusy(dom.kbFormSubmit, false, '', isRename ? '保存修改' : '创建知识库', null);
    dom.kbNameInput.value = kb ? (kb.name || '') : '';
    dom.kbDescInput.value = kb ? (kb.description || '') : '';
    dom.kbNameInput.removeAttribute('aria-invalid');
    dom.kbFormError.hidden = true;
    dom.kbFormError.textContent = '';
    updateKbFormCounts();
    openModal('kbFormModal', { initialFocus: dom.kbNameInput, returnFocus: opts.returnFocus });
  }

  async function submitKbForm(event) {
    event.preventDefault();
    const form = state.kbForm;
    if (form.saving) return;
    const name = dom.kbNameInput.value.trim();
    const description = dom.kbDescInput.value.trim();
    dom.kbNameInput.removeAttribute('aria-invalid');
    if (!name) {
      showKbFormError('请填写知识库名称。', dom.kbNameInput);
      return;
    }
    if (name.length > 60) {
      showKbFormError('名称不能超过 60 个字。', dom.kbNameInput);
      return;
    }
    if (description.length > 200) {
      showKbFormError('简介不能超过 200 个字。', dom.kbDescInput);
      return;
    }
    form.saving = true;
    dom.kbFormError.hidden = true;
    const idleLabel = form.mode === 'rename' ? '保存修改' : '创建知识库';
    setButtonBusy(dom.kbFormSubmit, true, form.mode === 'rename' ? '保存中…' : '创建中…', idleLabel, null);
    try {
      if (form.mode === 'rename') {
        const result = await api.updateKb(form.kbId, { name: name, description: description });
        if (result && result.kb) {
          const index = state.kbs.findIndex((kb) => kb.id === form.kbId);
          if (index >= 0) state.kbs[index] = Object.assign({}, state.kbs[index], result.kb);
        } else {
          const index = state.kbs.findIndex((kb) => kb.id === form.kbId);
          if (index >= 0) state.kbs[index] = Object.assign({}, state.kbs[index], { name: name, description: description });
        }
        form.saving = false;
        closeModal();
        toast('知识库已更新', 'success');
        renderKbChrome();
        refreshKbs({ silent: true });
      } else {
        const result = await api.createKb({ name: name, description: description });
        const newKb = result && result.kb ? result.kb : null;
        form.saving = false;
        closeModal();
        toast('已创建知识库「' + name + '」', 'success');
        const refreshed = await refreshKbs({ silent: true });
        if (newKb && newKb.id) {
          if (!kbById(newKb.id)) state.kbs.push(newKb);
          await selectKb(newKb.id, { force: true, closeSidebar: false });
        } else if (refreshed && refreshed.length) {
          const match = refreshed.find((kb) => kb.name === name);
          if (match) await selectKb(match.id, { force: true, closeSidebar: false });
        }
      }
    } catch (error) {
      form.saving = false;
      setButtonBusy(dom.kbFormSubmit, false, '', idleLabel, null);
      let message = errorMessage(error, '操作失败，请稍后重试。');
      if (error && error.status === 409 && !/同名|已存在|重复/.test(message)) message = '已有同名知识库，请换一个名称。';
      showKbFormError(message, dom.kbNameInput);
    }
  }

  function openDeleteKb(kbId, options) {
    const opts = options || {};
    const kb = kbById(kbId);
    if (!kb) return;
    state.deleteKb = { kbId: kbId, saving: false };
    dom.deleteKbName.textContent = kb.name || '未命名知识库';
    dom.deleteKbError.hidden = true;
    dom.deleteKbError.textContent = '';
    dom.deleteKbConfirmBtn.disabled = false;
    dom.deleteKbConfirmBtn.classList.remove('is-busy');
    setButtonText(dom.deleteKbConfirmBtn, '确认删除');
    const cancel = dom.deleteKbModal.querySelector('.modal-foot [data-modal-close]');
    openModal('deleteKbModal', { initialFocus: cancel, returnFocus: opts.returnFocus });
  }

  function cleanupKbLocal(kbId) {
    state.docsByKb.delete(kbId);
    state.messagesByKb.delete(kbId);
    state.uploadsByKb.delete(kbId);
    state.uploadQueue = state.uploadQueue.filter((job) => job.kbId !== kbId);
    state.docCache.clear();
    if (state.cite.open && state.cite.kbId === kbId) closeCitation({ restoreFocus: false });
  }

  async function confirmDeleteKb() {
    const job = state.deleteKb;
    if (!job.kbId || job.saving) return;
    const kb = kbById(job.kbId);
    if (!kb) return;
    job.saving = true;
    dom.deleteKbError.hidden = true;
    dom.deleteKbConfirmBtn.disabled = true;
    dom.deleteKbConfirmBtn.classList.add('is-busy');
    setButtonText(dom.deleteKbConfirmBtn, '删除中…');
    try {
      if (state.streaming && state.streaming.kbId === job.kbId) stopStream('delete');
      const result = await api.deleteKb(job.kbId);
      const wasCurrent = state.currentKbId === job.kbId;
      cleanupKbLocal(job.kbId);
      state.kbs = state.kbs.filter((item) => item.id !== job.kbId);
      state.deleteKb = { kbId: null, saving: false };
      closeModal();
      toast('已删除知识库「' + kb.name + '」', 'success');
      let refreshed = await refreshKbs({ silent: true });
      if (!refreshed) refreshed = state.kbs;
      const fallbackId = result && result.fallback_kb_id;
      let nextId = null;
      if (wasCurrent || !kbById(state.currentKbId)) {
        if (fallbackId && refreshed.some((item) => item.id === fallbackId)) nextId = fallbackId;
        if (!nextId) {
          const chosen = chooseInitialKb(refreshed);
          if (chosen) nextId = chosen.id;
        }
        if (!nextId && fallbackId) {
          const second = await refreshKbs({ silent: true });
          if (second) {
            refreshed = second;
            if (second.some((item) => item.id === fallbackId)) nextId = fallbackId;
            else if (second[0]) nextId = second[0].id;
          }
        }
        if (nextId) {
          await selectKb(nextId, { force: true });
        } else {
          state.currentKbId = null;
          writeStorage(LS_CURRENT_KB, null);
          renderKbChrome();
          renderDocList();
          renderChat();
          updateComposerState();
        }
      } else {
        renderKbChrome();
        if (state.popover === 'kb') renderKbList();
      }
    } catch (error) {
      job.saving = false;
      dom.deleteKbConfirmBtn.disabled = false;
      dom.deleteKbConfirmBtn.classList.remove('is-busy');
      setButtonText(dom.deleteKbConfirmBtn, '确认删除');
      dom.deleteKbError.textContent = errorMessage(error, '删除知识库失败，请稍后重试。');
      dom.deleteKbError.hidden = false;
    }
  }

  async function reindexKb(kbId) {
    if (!kbId || state.reindexingKbId) return;
    const kb = kbById(kbId);
    if (!kb) return;
    closePopovers();
    if (state.streaming && state.streaming.kbId === kbId) stopStream('reindex');
    state.reindexingKbId = kbId;
    renderKbChrome();
    try {
      const result = await api.reindexKb(kbId);
      const documents = result && result.documents != null ? result.documents : 0;
      const chunks = result && result.chunks != null ? result.chunks : 0;
      toast('索引重建完成：' + formatNumber(documents) + ' 篇文档，' + formatNumber(chunks) + ' 个片段。', 'success', { duration: 4500 });
      state.docCache.clear();
      await refreshKbs({ silent: true });
      if (state.currentKbId === kbId) {
        await loadDocs(kbId, { silent: true });
        renderKbChrome();
      }
    } catch (error) {
      toast('重建索引失败：' + errorMessage(error, '请稍后重试。'), 'error', { duration: 7000 });
    } finally {
      state.reindexingKbId = null;
      renderKbChrome();
    }
  }

  // ── 文件上传 ───────────────────────────────────────────────
  function openFilePicker() {
    if (!canUseCurrentKb()) {
      if (!isOffline()) toast('请先创建或选择一个知识库。', 'info');
      return;
    }
    dom.fileInput.value = '';
    dom.fileInput.click();
  }

  function removeUpload(kbId, uploadId) {
    const list = getUploads(kbId);
    const index = list.findIndex((item) => item.id === uploadId);
    if (index >= 0) list.splice(index, 1);
  }

  function enqueueFiles(fileList, kbId) {
    if (!kbId || !kbById(kbId) || isOffline()) {
      if (!isOffline()) toast('请先创建或选择一个知识库。', 'info');
      return;
    }
    const files = Array.from(fileList || []);
    if (!files.length) return;
    let accepted = 0;
    files.forEach((file) => {
      if (!file) return;
      if (file.size > MAX_FILE_BYTES) {
        toast('文件「' + file.name + '」超过 20MB 上限，未上传。', 'error', { duration: 6500 });
        return;
      }
      const job = { id: uid('up'), kbId: kbId, file: file };
      state.uploadQueue.push(job);
      getUploads(kbId).push({ id: job.id, name: file.name, size: file.size });
      accepted += 1;
    });
    if (accepted && state.currentKbId === kbId) renderDocList();
    if (accepted) processUploadQueue();
  }

  async function processUploadQueue() {
    if (state.uploadRunning) return;
    state.uploadRunning = true;
    try {
      while (state.uploadQueue.length) {
        const job = state.uploadQueue.shift();
        const kbId = job.kbId;
        if (!kbById(kbId)) {
          removeUpload(kbId, job.id);
          if (state.currentKbId === kbId) renderDocList();
          continue;
        }
        try {
          const result = await api.uploadDocument(kbId, job.file);
          const documents = result && Array.isArray(result.documents) ? result.documents : [];
          const errors = result && Array.isArray(result.errors) ? result.errors : [];
          errors.forEach((item) => {
            const filename = item && item.filename ? item.filename : job.file.name;
            const message = item && item.message ? item.message : '文件解析失败';
            toast('「' + filename + '」：' + message, 'error', { duration: 7500 });
          });
          removeUpload(kbId, job.id);
          if (state.currentKbId === kbId) renderDocList();
          await Promise.allSettled([
            refreshKbs({ silent: true }),
            loadDocs(kbId, { silent: true })
          ]);
          if (state.currentKbId === kbId) renderDocList();
          if (documents.length && !errors.length) {
            const firstTitle = documents[0] && documents[0].title ? documents[0].title : job.file.name;
            toast('已导入「' + firstTitle + '」' + (documents.length > 1 ? ' 等 ' + documents.length + ' 篇' : ''), 'success');
          } else if (documents.length && errors.length) {
            toast('部分导入成功：' + documents.length + ' 篇已入库，' + errors.length + ' 个文件失败。', 'info', { duration: 5500 });
          } else if (!documents.length && !errors.length) {
            toast('文件已提交，正在刷新文档列表。', 'info');
          }
        } catch (error) {
          removeUpload(kbId, job.id);
          if (state.currentKbId === kbId) renderDocList();
          const details = error && error.status === 422 && Array.isArray(error.details) ? error.details : null;
          if (details && details.length) {
            details.slice(0, 6).forEach((item) => {
              const filename = item && item.filename ? item.filename : job.file.name;
              const message = item && item.message ? item.message : '文件解析失败';
              toast('「' + filename + '」：' + message, 'error', { duration: 7500 });
            });
            if (details.length > 6) toast('另有 ' + (details.length - 6) + ' 条失败详情未展开，请检查文件后重试。', 'error');
          } else {
            toast('导入「' + job.file.name + '」失败：' + errorMessage(error, '请检查文件后重试。'), 'error', { duration: 7500 });
          }
        }
      }
    } finally {
      state.uploadRunning = false;
    }
  }

  // ── 粘贴文本 ───────────────────────────────────────────────
  function updatePasteCounts() {
    dom.pasteTitleCount.textContent = dom.pasteTitleInput.value.length + ' / 120';
    dom.pasteCharCount.textContent = normalizeText(dom.pasteContentInput.value).length + ' 字';
  }

  function showPasteError(message, field) {
    dom.pasteFormError.textContent = message;
    dom.pasteFormError.hidden = false;
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      try { field.focus(); } catch (_error) { /* ignore */ }
    }
  }

  function openPasteModal() {
    if (!canUseCurrentKb()) {
      if (!isOffline()) toast('请先创建或选择一个知识库。', 'info');
      return;
    }
    state.paste = { kbId: state.currentKbId, saving: false };
    dom.pasteTitleInput.value = '';
    dom.pasteContentInput.value = '';
    dom.pasteTitleInput.removeAttribute('aria-invalid');
    dom.pasteContentInput.removeAttribute('aria-invalid');
    dom.pasteFormError.hidden = true;
    dom.pasteFormError.textContent = '';
    dom.pasteSubmitBtn.dataset.locked = 'false';
    setButtonBusy(dom.pasteSubmitBtn, false, '', '导入知识库', null);
    updatePasteCounts();
    openModal('pasteModal', { initialFocus: dom.pasteTitleInput });
  }

  async function submitPasteForm(event) {
    event.preventDefault();
    const job = state.paste;
    if (job.saving || !job.kbId) return;
    const title = dom.pasteTitleInput.value.trim();
    const content = normalizeText(dom.pasteContentInput.value);
    dom.pasteTitleInput.removeAttribute('aria-invalid');
    dom.pasteContentInput.removeAttribute('aria-invalid');
    if (!title) { showPasteError('请填写文本标题。', dom.pasteTitleInput); return; }
    if (title.length > 120) { showPasteError('标题不能超过 120 个字。', dom.pasteTitleInput); return; }
    if (!content.trim()) { showPasteError('请粘贴或输入正文内容。', dom.pasteContentInput); return; }
    job.saving = true;
    dom.pasteFormError.hidden = true;
    setButtonBusy(dom.pasteSubmitBtn, true, '导入中…', '导入知识库', null);
    try {
      await api.createTextDocument(job.kbId, { title: title, content: content });
      job.saving = false;
      closeModal();
      toast('已导入「' + title + '」', 'success');
      const kbId = job.kbId;
      state.paste = { kbId: null, saving: false };
      await Promise.allSettled([
        refreshKbs({ silent: true }),
        loadDocs(kbId, { silent: true })
      ]);
      if (state.currentKbId === kbId) {
        renderKbChrome();
        renderDocList();
        if (getMessages(kbId).length === 0) renderChat();
      }
    } catch (error) {
      job.saving = false;
      setButtonBusy(dom.pasteSubmitBtn, false, '', '导入知识库', null);
      showPasteError(errorMessage(error, '导入失败，请稍后重试。'));
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 11. 设置
  // ═══════════════════════════════════════════════════════════

  const DEFAULT_SETTINGS = {
    temperature: 0.2, top_k: 5, chunk_size: 600, chunk_overlap: 80, min_score: 0.12
  };

  function setRangeValue(input, value, fallback) {
    const number = Number(value);
    const next = Number.isFinite(number) ? number : fallback;
    input.value = String(clamp(next, Number(input.min), Number(input.max)));
  }

  function paintRange(input, output, formatter) {
    if (!input) return;
    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    const value = Number(input.value);
    const ratio = max > min ? (value - min) / (max - min) : 0;
    input.style.setProperty('--fill', (clamp(ratio, 0, 1) * 100).toFixed(2) + '%');
    if (output) output.textContent = formatter ? formatter(value) : String(value);
  }

  function validateOverlapLive() {
    const size = Number(dom.retrievalChunkSize.value) || 0;
    const overlap = Number(dom.retrievalChunkOverlap.value) || 0;
    const field = dom.retrievalChunkOverlap.closest('.range-field');
    const invalid = overlap >= size;
    if (field) field.classList.toggle('is-invalid', invalid);
    dom.overlapHint.classList.toggle('is-error', invalid);
    dom.overlapHint.textContent = invalid
      ? '分块重叠必须小于分块大小（当前 ' + overlap + ' ≥ ' + size + '），请调小重叠或增大分块。'
      : '重叠必须小于分块大小，建议为分块大小的 10% – 20%。';
    if (invalid) dom.retrievalChunkOverlap.setAttribute('aria-invalid', 'true');
    else dom.retrievalChunkOverlap.removeAttribute('aria-invalid');
  }

  function syncSettingsOutputs() {
    paintRange(dom.llmTemperature, dom.llmTemperatureOut, (value) => value.toFixed(1));
    paintRange(dom.retrievalTopK, dom.retrievalTopKOut, (value) => String(Math.round(value)));
    paintRange(dom.retrievalChunkSize, dom.retrievalChunkSizeOut, (value) => String(Math.round(value)));
    paintRange(dom.retrievalChunkOverlap, dom.retrievalChunkOverlapOut, (value) => String(Math.round(value)));
    paintRange(dom.retrievalMinScore, dom.retrievalMinScoreOut, (value) => value.toFixed(2));
    validateOverlapLive();
  }

  function updateKeyUi() {
    const saved = state.settings && state.settings.llm ? state.settings.llm : {};
    const hasSaved = Boolean(saved.api_key_set);
    const masked = saved.api_key_masked || '••••••••';
    const ss = state.settingsState;
    if (ss.clearKey) {
      dom.llmApiKey.placeholder = '输入新的 API Key（保存后替换）';
      dom.keyStatusHint.textContent = '保存后将清除已保存的密钥，并使用本地抽取式回答。';
      dom.keyStatusHint.classList.add('is-error');
      dom.clearKeyBtn.hidden = false;
      dom.clearKeyBtn.textContent = '撤销清除';
      dom.clearKeyBtn.classList.add('is-active');
      dom.clearKeyBtn.setAttribute('aria-pressed', 'true');
    } else {
      dom.llmApiKey.placeholder = hasSaved ? '已保存 · ' + masked + '，留空保持不变' : '输入 API Key（仅保存在本机）';
      dom.keyStatusHint.textContent = hasSaved ? '已保存密钥：' + masked : '尚未配置密钥；未填写时使用本地抽取式回答。';
      dom.keyStatusHint.classList.remove('is-error');
      dom.clearKeyBtn.hidden = !hasSaved;
      dom.clearKeyBtn.textContent = '清除密钥';
      dom.clearKeyBtn.classList.remove('is-active');
      dom.clearKeyBtn.setAttribute('aria-pressed', 'false');
    }
    dom.keyStatusHint.classList.add('field-hint--key');
  }

  function setKeyVisibility(visible) {
    const show = Boolean(visible);
    dom.llmApiKey.type = show ? 'text' : 'password';
    dom.toggleKeyBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
    dom.toggleKeyBtn.setAttribute('aria-label', show ? '隐藏 API Key' : '显示 API Key');
    dom.toggleKeyBtn.title = show ? '隐藏 API Key' : '显示 API Key';
  }

  function clearTestResult() {
    clearNode(dom.testResult);
    dom.testResult.hidden = true;
    dom.testResult.className = 'test-result';
  }

  function showTestResult(result, networkError) {
    clearNode(dom.testResult);
    dom.testResult.hidden = false;
    if (networkError) {
      dom.testResult.className = 'test-result is-fail';
      dom.testResult.append(icon('alert-circle'), el('span', { text: '连接测试失败：' + errorMessage(networkError, '请稍后重试。') }));
      return;
    }
    const data = result && typeof result === 'object' ? result : {};
    const ok = Boolean(data.ok);
    dom.testResult.className = 'test-result ' + (ok ? 'is-ok' : 'is-fail');
    const latency = Number(data.latency_ms);
    const pieces = [];
    pieces.push(el('span', { text: String(data.message || (ok ? '连接成功' : '连接失败')) }));
    if (Number.isFinite(latency)) pieces.push(el('span', { text: ' · 延迟 ' + Math.round(latency) + ' ms' }));
    if (Array.isArray(data.models) && data.models.length) {
      const shown = data.models.slice(0, 3).join('、');
      pieces.push(el('span', { text: ' · 可用模型：' + shown + (data.models.length > 3 ? ' 等 ' + data.models.length + ' 个' : '') }));
    }
    dom.testResult.append(icon(ok ? 'check-circle' : 'alert-circle'), el('span', {}, pieces));
  }

  function clearSettingsError() {
    dom.settingsError.hidden = true;
    dom.settingsError.textContent = '';
    $$('[aria-invalid="true"]', dom.settingsForm).forEach((input) => {
      if (input !== dom.retrievalChunkSize && input !== dom.retrievalChunkOverlap) input.removeAttribute('aria-invalid');
    });
    $$('.range-field.is-invalid', dom.settingsPanelRetrieval).forEach((field) => field.classList.remove('is-invalid'));
    dom.overlapHint.classList.remove('is-error');
    dom.overlapHint.textContent = '重叠必须小于分块大小，建议为分块大小的 10% – 20%。';
  }

  function showSettingsError(message, field, tab) {
    dom.settingsError.textContent = message;
    dom.settingsError.hidden = false;
    if (tab) setSettingsTab(tab);
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      const rangeField = field.closest('.range-field');
      if (rangeField) rangeField.classList.add('is-invalid');
      try { field.focus({ preventScroll: false }); } catch (_error) { /* ignore */ }
    }
    try { dom.settingsError.scrollIntoView({ block: 'nearest' }); } catch (_error) { /* ignore */ }
  }

  function setSettingsTab(tab, focus) {
    const next = tab === 'retrieval' ? 'retrieval' : 'llm';
    const isLlm = next === 'llm';
    dom.settingsTabLlm.classList.toggle('is-active', isLlm);
    dom.settingsTabRetrieval.classList.toggle('is-active', !isLlm);
    dom.settingsTabLlm.setAttribute('aria-selected', isLlm ? 'true' : 'false');
    dom.settingsTabRetrieval.setAttribute('aria-selected', isLlm ? 'false' : 'true');
    dom.settingsTabLlm.tabIndex = isLlm ? 0 : -1;
    dom.settingsTabRetrieval.tabIndex = isLlm ? -1 : 0;
    dom.settingsPanelLlm.hidden = !isLlm;
    dom.settingsPanelRetrieval.hidden = isLlm;
    if (focus) {
      const active = isLlm ? dom.settingsTabLlm : dom.settingsTabRetrieval;
      try { active.focus({ preventScroll: true }); } catch (_error) { /* ignore */ }
    }
  }

  function renderSettingsState() {
    const ss = state.settingsState;
    dom.settingsLoading.hidden = !ss.loading;
    const showLoadError = Boolean(ss.loadError) && !ss.loading;
    dom.settingsLoadError.hidden = !showLoadError;
    dom.settingsLoadErrorText.textContent = ss.loadError || '';
    dom.settingsPanels.hidden = ss.loading || showLoadError;
    dom.saveSettingsBtn.disabled = ss.loading || ss.saving || ss.testing || showLoadError;
    dom.testConnectionBtn.disabled = ss.loading || ss.saving || ss.testing || showLoadError;
    dom.saveSettingsBtn.classList.toggle('is-busy', ss.saving);
    dom.saveSettingsBtn.setAttribute('aria-busy', ss.saving ? 'true' : 'false');
    dom.testConnectionBtn.classList.toggle('is-busy', ss.testing);
    dom.testConnectionBtn.setAttribute('aria-busy', ss.testing ? 'true' : 'false');
    setButtonBusy(dom.saveSettingsBtn, ss.saving, '保存中…', '保存设置', 'check');
    setButtonBusy(dom.testConnectionBtn, ss.testing, '测试中…', '测试连接', 'activity');
    dom.saveSettingsBtn.dataset.locked = showLoadError || ss.testing ? 'true' : 'false';
    dom.saveSettingsBtn.disabled = ss.loading || ss.saving || ss.testing || showLoadError;
    dom.testConnectionBtn.dataset.locked = showLoadError ? 'true' : 'false';
    dom.testConnectionBtn.disabled = ss.loading || ss.saving || ss.testing || showLoadError;
    dom.settingsTabLlm.disabled = ss.loading || showLoadError;
    dom.settingsTabRetrieval.disabled = ss.loading || showLoadError;
  }

  function fillSettingsForm(settings) {
    const data = settings && typeof settings === 'object' ? settings : {};
    const llm = data.llm && typeof data.llm === 'object' ? data.llm : {};
    const retrieval = data.retrieval && typeof data.retrieval === 'object' ? data.retrieval : {};
    state.settingsState.clearKey = false;
    dom.llmBaseUrl.value = llm.base_url || '';
    dom.llmApiKey.value = '';
    setKeyVisibility(false);
    dom.llmModel.value = llm.model || '';
    setRangeValue(dom.llmTemperature, llm.temperature, DEFAULT_SETTINGS.temperature);
    setRangeValue(dom.retrievalTopK, retrieval.top_k, DEFAULT_SETTINGS.top_k);
    setRangeValue(dom.retrievalChunkSize, retrieval.chunk_size, DEFAULT_SETTINGS.chunk_size);
    setRangeValue(dom.retrievalChunkOverlap, retrieval.chunk_overlap, DEFAULT_SETTINGS.chunk_overlap);
    setRangeValue(dom.retrievalMinScore, retrieval.min_score, DEFAULT_SETTINGS.min_score);
    $$('[aria-invalid="true"]', dom.settingsForm).forEach((input) => input.removeAttribute('aria-invalid'));
    dom.settingsError.hidden = true;
    dom.settingsError.textContent = '';
    updateKeyUi();
    syncSettingsOutputs();
    clearTestResult();
  }

  async function openSettings(event) {
    if (isOffline()) return;
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closePopovers();
    setSettingsTab('llm');
    state.settingsState = { loading: true, saving: false, testing: false, loaded: false, loadError: null, clearKey: false };
    dom.settingsError.hidden = true;
    dom.settingsError.textContent = '';
    clearTestResult();
    renderSettingsState();
    openModal('settingsModal', { returnFocus: returnFocus, initialFocus: null });
    const reqId = state.settingsReqId + 1;
    state.settingsReqId = reqId;
    try {
      const settings = await api.getSettings();
      if (state.settingsReqId !== reqId) return;
      state.settings = settings;
      fillSettingsForm(settings);
      state.settingsState.loading = false;
      state.settingsState.loaded = true;
      renderSettingsState();
      renderTopK();
      focusFirst(dom.settingsModal.querySelector('.modal-card'), dom.llmBaseUrl);
    } catch (error) {
      if (state.settingsReqId !== reqId) return;
      state.settingsState.loading = false;
      state.settingsState.loaded = false;
      state.settingsState.loadError = errorMessage(error, '读取设置失败，请稍后重试。');
      renderSettingsState();
    }
  }

  async function reloadSettingsFromModal() {
    const reqId = state.settingsReqId + 1;
    state.settingsReqId = reqId;
    state.settingsState.loading = true;
    state.settingsState.saving = false;
    state.settingsState.testing = false;
    state.settingsState.loadError = null;
    state.settingsState.loaded = false;
    clearTestResult();
    renderSettingsState();
    try {
      const settings = await api.getSettings();
      if (state.settingsReqId !== reqId) return;
      state.settings = settings;
      fillSettingsForm(settings);
      state.settingsState.loading = false;
      state.settingsState.loaded = true;
      renderSettingsState();
      renderTopK();
      focusFirst(dom.settingsModal.querySelector('.modal-card'), dom.llmBaseUrl);
    } catch (error) {
      if (state.settingsReqId !== reqId) return;
      state.settingsState.loading = false;
      state.settingsState.loaded = false;
      state.settingsState.loadError = errorMessage(error, '读取设置失败，请稍后重试。');
      renderSettingsState();
    }
  }

  function readSettingsPayload() {
    const baseUrl = dom.llmBaseUrl.value.trim();
    const model = dom.llmModel.value.trim();
    const apiKey = dom.llmApiKey.value.trim();
    const temperature = Number(dom.llmTemperature.value);
    const topK = Number(dom.retrievalTopK.value);
    const chunkSize = Number(dom.retrievalChunkSize.value);
    const chunkOverlap = Number(dom.retrievalChunkOverlap.value);
    const minScore = Number(dom.retrievalMinScore.value);

    if (baseUrl && !/^https?:\/\/[^\s]+$/i.test(baseUrl)) {
      return { error: { message: 'API Base URL 需要以 http:// 或 https:// 开头。', field: dom.llmBaseUrl, tab: 'llm' } };
    }
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      return { error: { message: '温度需要在 0 到 2 之间。', field: dom.llmTemperature, tab: 'llm' } };
    }
    if (!Number.isFinite(topK) || topK < 1 || topK > 10) {
      return { error: { message: 'Top K 需要在 1 到 10 之间。', field: dom.retrievalTopK, tab: 'retrieval' } };
    }
    if (!Number.isFinite(chunkSize) || chunkSize < 200 || chunkSize > 2000) {
      return { error: { message: '分块大小需要在 200 到 2000 字符之间。', field: dom.retrievalChunkSize, tab: 'retrieval' } };
    }
    if (!Number.isFinite(chunkOverlap) || chunkOverlap < 0 || chunkOverlap > 500) {
      return { error: { message: '分块重叠需要在 0 到 500 字符之间。', field: dom.retrievalChunkOverlap, tab: 'retrieval' } };
    }
    if (chunkOverlap >= chunkSize) {
      return {
        error: {
          message: '分块重叠必须小于分块大小，请调小重叠或增大分块后再保存。',
          field: dom.retrievalChunkOverlap, tab: 'retrieval', overlap: true
        }
      };
    }
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
      return { error: { message: '相关度阈值需要在 0 到 1 之间。', field: dom.retrievalMinScore, tab: 'retrieval' } };
    }

    const llm = {
      base_url: baseUrl,
      model: model,
      temperature: Number(temperature.toFixed(1))
    };
    // 关键语义：api_key 为空输入且未点击「清除密钥」时，必须省略该字段（保持已保存密钥不变）。
    if (state.settingsState.clearKey) llm.api_key = '';
    else if (apiKey) llm.api_key = apiKey;

    return {
      payload: {
        llm: llm,
        retrieval: {
          top_k: Math.round(topK),
          chunk_size: Math.round(chunkSize),
          chunk_overlap: Math.round(chunkOverlap),
          min_score: Number(minScore.toFixed(2))
        }
      },
      llmForTest: Object.assign({}, llm)
    };
  }

  async function refreshServicesAfterSettings() {
    renderTopK();
    try {
      const health = await api.getHealth();
      state.health = health;
      renderMode();
    } catch (error) {
      toast('设置已保存，但刷新服务状态失败：' + errorMessage(error, '请稍后刷新页面。'), 'error', { duration: 6500 });
    }
  }

  async function submitSettingsForm(event) {
    event.preventDefault();
    const ss = state.settingsState;
    if (ss.loading || ss.saving || ss.testing || ss.loadError) return;
    clearSettingsError();
    const read = readSettingsPayload();
    if (read.error) {
      if (read.error.overlap) validateOverlapLive();
      showSettingsError(read.error.message, read.error.field, read.error.tab);
      return;
    }
    const reqId = state.settingsReqId;
    ss.saving = true;
    renderSettingsState();
    try {
      const saved = await api.updateSettings(read.payload);
      state.settings = saved;
      if (state.settingsReqId === reqId) {
        ss.saving = false;
        ss.clearKey = false;
        renderSettingsState();
        closeModal();
        toast('设置已保存', 'success');
      }
      await refreshServicesAfterSettings();
    } catch (error) {
      if (state.settingsReqId === reqId) {
        ss.saving = false;
        renderSettingsState();
        showSettingsError(errorMessage(error, '保存设置失败，请稍后重试。'));
      } else {
        toast('保存设置失败：' + errorMessage(error, '请稍后重试。'), 'error');
      }
    }
  }

  async function testConnection() {
    const ss = state.settingsState;
    if (ss.loading || ss.saving || ss.testing || !ss.loaded) return;
    clearSettingsError();
    clearTestResult();
    const baseUrl = dom.llmBaseUrl.value.trim();
    const model = dom.llmModel.value.trim();
    const key = dom.llmApiKey.value.trim();
    if (baseUrl && !/^https?:\/\/[^\s]+$/i.test(baseUrl)) {
      showTestResult({ ok: false, message: '请先填写有效的 API Base URL（http:// 或 https:// 开头）。' });
      return;
    }
    const llm = { base_url: baseUrl, model: model };
    if (key) llm.api_key = key; // 留空时省略，由后端使用已保存密钥
    const reqId = state.settingsReqId;
    ss.testing = true;
    renderSettingsState();
    dom.testResult.hidden = false;
    dom.testResult.className = 'test-result is-pending';
    clearNode(dom.testResult);
    dom.testResult.append(icon('loader', 'icon--spin'), el('span', { text: '正在测试连接…' }));
    try {
      const result = await api.testSettings({ llm: llm });
      if (state.settingsReqId !== reqId) return;
      ss.testing = false;
      renderSettingsState();
      showTestResult(result);
    } catch (error) {
      if (state.settingsReqId !== reqId) return;
      ss.testing = false;
      renderSettingsState();
      showTestResult(null, error);
    }
  }

  function handleSettingsInput(event) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target === dom.llmApiKey) {
      if (dom.llmApiKey.value.length > 0 && state.settingsState.clearKey) state.settingsState.clearKey = false;
      updateKeyUi();
      // 输入变化后清除密钥的错误态
      if (!state.settingsState.clearKey) dom.llmApiKey.removeAttribute('aria-invalid');
    }
    if (target.matches('input[type="range"]')) syncSettingsOutputs();
    if (target.matches('input, textarea')) {
      dom.settingsError.hidden = true;
      dom.settingsError.textContent = '';
      if (target !== dom.retrievalChunkSize && target !== dom.retrievalChunkOverlap) target.removeAttribute('aria-invalid');
    }
    if (target === dom.retrievalChunkSize || target === dom.retrievalChunkOverlap) validateOverlapLive();
  }

  // ═══════════════════════════════════════════════════════════
  // 12. 首次加载与全局事件
  // ═══════════════════════════════════════════════════════════

  async function bootstrap(options) {
    const opts = options || {};
    if (state.connecting && !state.booted && opts.first) {
      // 首屏由静态骨架覆盖，这里只负责发起加载
    }
    state.connecting = true;
    state.fatalError = null;
    state.popover = null;
    dom.kbPopover.hidden = true;
    dom.kbActionsPopover.hidden = true;
    state.health = null;
    if (!opts.first) {
      renderMode();
      renderKbChrome();
      renderDocList();
      renderChat();
      updateComposerState();
    }
    try {
      const results = await Promise.all([api.getHealth(), api.getKbs()]);
      const health = results[0];
      let items = results[1] && Array.isArray(results[1].items) ? results[1].items : [];
      if (!items.length) {
        try {
          const created = await api.createKb({ name: '我的知识库', description: '知渊自动创建的默认知识库' });
          if (created && created.kb) items = [created.kb];
        } catch (_error) { /* 下方统一判断 */ }
        if (!items.length) throw new Error('尚未创建可用的知识库，请稍后重试。');
      }
      state.kbs = items;
      state.health = health;
      const next = chooseInitialKb(items);
      state.currentKbId = next ? next.id : null;
      if (state.currentKbId) writeStorage(LS_CURRENT_KB, state.currentKbId);
      state.connecting = false;
      state.fatalError = null;
      state.booted = true;
      renderMode();
      renderKbChrome();
      renderDocList();
      renderChat({ scroll: 'bottom' });
      updateComposerState();
      dom.app.dataset.ready = 'true';

      const settingsPromise = api.getSettings().then((settings) => {
        state.settings = settings;
        state.settingsState.loaded = true;
        renderTopK();
      }).catch(() => { /* 打开设置时可重试；此时使用默认 Top K */ });
      const docsPromise = state.currentKbId ? loadDocs(state.currentKbId) : Promise.resolve();
      await Promise.all([settingsPromise, docsPromise]);
    } catch (error) {
      state.connecting = false;
      state.fatalError = errorMessage(error, '无法连接到知渊服务，请确认服务已启动。');
      state.health = null;
      state.kbs = [];
      state.currentKbId = null;
      renderMode();
      renderKbChrome();
      renderDocList();
      renderChat();
      updateComposerState();
      dom.app.dataset.ready = 'true';
    } finally {
      if (opts.first) {
        const boot = dom.bootScreen;
        if (boot) {
          boot.classList.add('is-hiding');
          window.setTimeout(() => { boot.hidden = true; }, 540);
        }
      }
    }
  }

  function closeTopLayer() {
    if (state.popover) {
      closePopovers({ restoreFocus: true });
      return true;
    }
    if (state.cite.open) {
      closeCitation();
      return true;
    }
    if (state.modal.id) {
      closeModal();
      return true;
    }
    if (state.mobileSidebarOpen) {
      setMobileSidebar(false, { restoreFocus: true });
      return true;
    }
    return false;
  }

  function getTrapContainer() {
    if (state.cite.open) return dom.citeDrawer;
    if (state.modal.id) {
      const layer = document.getElementById(state.modal.id);
      return layer ? layer.querySelector('.modal-card') : null;
    }
    if (state.mobileSidebarOpen && window.innerWidth <= 980) return dom.sidebar;
    return null;
  }

  function handleGlobalKeydown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      if (closeTopLayer()) event.preventDefault();
      return;
    }
    if (event.key === 'Tab') {
      const container = getTrapContainer();
      if (!container) return;
      const focusable = getFocusable(container);
      if (!focusable.length) {
        event.preventDefault();
        try { container.focus({ preventScroll: true }); } catch (_error) { /* ignore */ }
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !container.contains(active)) {
          event.preventDefault();
          try { last.focus({ preventScroll: true }); } catch (_error) { /* ignore */ }
        }
      } else if (active === last || !container.contains(active)) {
        event.preventDefault();
        try { first.focus({ preventScroll: true }); } catch (_error) { /* ignore */ }
      }
    }
  }

  function handleDocumentClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const closeTrigger = target.closest('[data-modal-close]');
    if (closeTrigger) {
      const layer = closeTrigger.closest('.modal-layer');
      if (layer && state.modal.id === layer.id) {
        closeModal();
      }
      return;
    }
    if (target.classList && target.classList.contains('modal-layer')) {
      if (state.modal.id === target.id) closeModal();
      return;
    }
    if (state.popover) {
      if (!target.closest('.popover') && !target.closest('#kbPickerBtn') && !target.closest('#kbMoreBtn')) {
        closePopovers();
      }
    }
  }

  function handleKbListKeydown(event) {
    const options = $$('.kb-option', dom.kbList);
    if (!options.length) return;
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    let index = options.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') index = (index + 1) % options.length;
    else if (event.key === 'ArrowUp') index = (index - 1 + options.length) % options.length;
    else if (event.key === 'Home') index = 0;
    else index = options.length - 1;
    try { options[index].focus({ preventScroll: true }); } catch (_error) { options[index].focus(); }
  }

  function handleKbActionsKeydown(event) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = $$('.menu-item', dom.kbActionsPopover);
    if (!items.length) return;
    event.preventDefault();
    let index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') index = (index + 1) % items.length;
    else if (event.key === 'ArrowUp') index = (index - 1 + items.length) % items.length;
    else if (event.key === 'Home') index = 0;
    else index = items.length - 1;
    items[index].focus();
  }

  function handleDocListClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const retry = target.closest('[data-doc-retry]');
    if (retry) {
      if (state.currentKbId) loadDocs(state.currentKbId);
      return;
    }
    const deleteButton = target.closest('[data-doc-delete]');
    if (deleteButton) {
      event.stopPropagation();
      if (state.currentKbId) openDeleteDoc(deleteButton.dataset.docDelete, state.currentKbId);
      return;
    }
    const openButton = target.closest('[data-doc-open]');
    if (openButton && state.currentKbId) {
      const entry = getDocsEntry(state.currentKbId);
      const doc = entry.items.find((item) => item.id === openButton.dataset.docOpen);
      if (doc) openDocPreview(doc.id, { kbId: state.currentKbId, title: doc.title || doc.filename || '文档预览' });
    }
  }

  function handleDragEnter(event) {
    if (!hasDraggedFiles(event) || !canUseCurrentKb()) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth += 1;
    dom.dropZone.classList.add('is-dragover');
  }

  function handleDragOver(event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = canUseCurrentKb() ? 'copy' : 'none';
  }

  function handleDragLeave(event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dom.dropZone.classList.remove('is-dragover');
  }

  function handleDrop(event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth = 0;
    dom.dropZone.classList.remove('is-dragover');
    if (!canUseCurrentKb()) {
      if (!isOffline()) toast('请先创建或选择一个知识库，再导入文档。', 'info');
      return;
    }
    enqueueFiles(event.dataTransfer.file || event.dataTransfer.files, state.currentKbId);
  }

  let dragDepth = 0;

  function hasDraggedFiles(event) {
    const transfer = event && event.dataTransfer;
    if (!transfer) return false;
    const types = transfer.types;
    if (!types) return false;
    for (let i = 0; i < types.length; i += 1) {
      if (types[i] === 'Files') return true;
    }
    return false;
  }

  function handleWindowDragOver(event) {
    if (hasDraggedFiles(event)) event.preventDefault();
  }

  function handleWindowDrop(event) {
    if (hasDraggedFiles(event)) event.preventDefault();
  }

  function handleComposerKeydown(event) {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.isComposing || event.keyCode === 229 || isComposing) return;
    event.preventDefault();
    if (state.streaming) return;
    sendCurrentQuestion();
  }

  let isComposing = false;

  function bindSettingsEvents() {
    dom.settingsForm.addEventListener('submit', submitSettingsForm);
    dom.settingsForm.addEventListener('input', handleSettingsInput);
    dom.settingsTabs = $('.settings-tabs');
    dom.settingsTabs.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-settings-tab]') : null;
      if (target && !target.disabled) setSettingsTab(target.dataset.settingsTab);
    });
    dom.settingsTabs.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const current = event.target instanceof Element ? event.target.closest('[data-settings-tab]') : null;
      if (!current || current.disabled) return;
      let next = current.dataset.settingsTab === 'llm' ? 'retrieval' : 'llm';
      if (event.key === 'Home') next = 'llm';
      else if (event.key === 'End') next = 'retrieval';
      setSettingsTab(next, true);
    });
    dom.toggleKeyBtn.addEventListener('click', () => setKeyVisibility(dom.llmApiKey.type === 'password'));
    dom.clearKeyBtn.addEventListener('click', () => {
      if (!state.settings || !state.settings.llm || !state.settings.llm.api_key_set) return;
      state.settingsState.clearKey = !state.settingsState.clearKey;
      dom.llmApiKey.value = '';
      setKeyVisibility(false);
      dom.llmApiKey.removeAttribute('aria-invalid');
      updateKeyUi();
      dom.settingsError.hidden = true;
    });
    dom.testConnectionBtn.addEventListener('click', testConnection);
    dom.settingsRetryBtn.addEventListener('click', reloadSettingsFromModal);
  }

  function bindEvents() {
    document.addEventListener('keydown', handleGlobalKeydown);
    document.addEventListener('click', handleDocumentClick);

    window.addEventListener('resize', () => {
      if (window.innerWidth > 980 && state.mobileSidebarOpen) setMobileSidebar(false, { restoreFocus: false });
    });

    // 侧栏 / 知识库
    dom.menuToggleBtn.addEventListener('click', () => setMobileSidebar(true));
    dom.closeSidebarBtn.addEventListener('click', () => setMobileSidebar(false, { restoreFocus: true }));
    dom.sidebarOverlay.addEventListener('click', () => setMobileSidebar(false, { restoreFocus: true }));
    dom.kbPickerBtn.addEventListener('click', () => togglePopover('kb'));
    dom.kbMoreBtn.addEventListener('click', () => togglePopover('actions'));
    dom.kbList.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('.kb-option') : null;
      if (target && target.dataset.kbId) selectKb(target.dataset.kbId);
    });
    dom.kbList.addEventListener('keydown', handleKbListKeydown);
    dom.kbActionsPopover.addEventListener('keydown', handleKbActionsKeydown);
    dom.kbActionsPopover.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-kb-action]') : null;
      const kb = currentKb();
      if (!target || !kb) return;
      const action = target.dataset.kbAction;
      if (action === 'rename') openKbForm('rename', kb.id, { returnFocus: dom.kbMoreBtn });
      else if (action === 'delete') openDeleteKb(kb.id, { returnFocus: dom.kbMoreBtn });
      else if (action === 'reindex') {
        closePopovers({ restoreFocus: true });
        reindexKb(kb.id);
      }
    });
    dom.brandNewKbBtn.addEventListener('click', () => openKbForm('create'));
    dom.newKbPopoverBtn.addEventListener('click', () => openKbForm('create'));

    // 导入与文档
    dom.dropZone.addEventListener('click', openFilePicker);
    dom.dropZone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openFilePicker();
      }
    });
    dom.pickFilesBtn.addEventListener('click', openFilePicker);
    dom.pasteTextBtn.addEventListener('click', openPasteModal);
    dom.fileInput.addEventListener('change', () => {
      const files = dom.fileInput.files ? Array.from(dom.fileInput.files) : [];
      const kbId = state.currentKbId;
      dom.fileInput.value = '';
      enqueueFiles(files, kbId);
    });
    dom.dropZone.addEventListener('dragenter', handleDragEnter);
    dom.dropZone.addEventListener('dragover', handleDragOver);
    dom.dropZone.addEventListener('dragleave', handleDragLeave);
    dom.dropZone.addEventListener('drop', handleDrop);
    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);
    dom.refreshDocsBtn.addEventListener('click', () => { if (state.currentKbId) loadDocs(state.currentKbId); });
    dom.docList.addEventListener('click', handleDocListClick);
    dom.openSettingsBtn.addEventListener('click', openSettings);

    // 问答区
    dom.chatContent.addEventListener('click', handleChatContentClick);
    dom.chatScroll.addEventListener('scroll', handleChatScroll, { passive: true });
    dom.scrollDownBtn.addEventListener('click', () => {
      state.stickToBottom = true;
      scrollToBottom('smooth');
      updateScrollDownButton();
    });
    dom.questionInput.addEventListener('input', () => { autoResizeInput(); updateComposerState(); });
    dom.questionInput.addEventListener('keydown', handleComposerKeydown);
    dom.questionInput.addEventListener('compositionstart', () => { isComposing = true; });
    dom.questionInput.addEventListener('compositionend', () => { isComposing = false; updateComposerState(); });
    dom.sendBtn.addEventListener('click', () => {
      if (state.streaming) stopStream('user');
      else sendCurrentQuestion();
    });

    // 引用抽屉
    dom.citeCloseBtn.addEventListener('click', () => closeCitation());
    dom.citeOverlay.addEventListener('click', () => closeCitation());
    dom.citeViewDocBtn.addEventListener('click', openDocFromCitation);
    dom.citeCopyBtn.addEventListener('click', copyCitationContent);

    // 知识库 / 粘贴 / 文档删除表单
    dom.kbForm.addEventListener('submit', submitKbForm);
    dom.kbNameInput.addEventListener('input', () => {
      dom.kbNameInput.removeAttribute('aria-invalid');
      dom.kbFormError.hidden = true;
      updateKbFormCounts();
    });
    dom.kbDescInput.addEventListener('input', () => {
      dom.kbFormError.hidden = true;
      updateKbFormCounts();
    });
    dom.deleteKbConfirmBtn.addEventListener('click', confirmDeleteKb);
    dom.pasteForm.addEventListener('submit', submitPasteForm);
    dom.pasteTitleInput.addEventListener('input', () => {
      dom.pasteTitleInput.removeAttribute('aria-invalid');
      dom.pasteFormError.hidden = true;
      updatePasteCounts();
    });
    dom.pasteContentInput.addEventListener('input', () => {
      dom.pasteContentInput.removeAttribute('aria-invalid');
      dom.pasteFormError.hidden = true;
      updatePasteCounts();
    });
    dom.deleteDocConfirmBtn.addEventListener('click', confirmDeleteDoc);

    // 文档预览
    dom.docPreviewModal.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const tab = target.closest('[data-preview-tab]');
      if (tab) {
        setPreviewTab(tab.dataset.previewTab);
        renderPreview();
        return;
      }
      if (target.closest('[data-preview-retry]')) retryDocPreview();
    });
    dom.docPreviewModal.addEventListener('keydown', (event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-preview-tab]') : null;
      if (!target || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      let next = state.preview.tab === 'full' ? 'chunks' : 'full';
      if (event.key === 'Home') next = 'full';
      else if (event.key === 'End') next = 'chunks';
      setPreviewTab(next);
      renderPreview();
      const active = dom.docPreviewModal.querySelector('[data-preview-tab="' + next + '"]');
      if (active) active.focus();
    });

    bindSettingsEvents();
  }

  function cacheDom() {
    const ids = [
      'bootScreen', 'app', 'sidebar', 'sidebarOverlay', 'closeSidebarBtn', 'brandNewKbBtn',
      'kbCard', 'kbPickerBtn', 'kbPickerName', 'kbPickerDesc', 'kbPickerStats', 'kbMoreBtn',
      'kbActionsPopover', 'reindexIndicator', 'kbPopover', 'kbPopoverCount', 'kbList', 'newKbPopoverBtn',
      'dropZone', 'fileInput', 'pickFilesBtn', 'pasteTextBtn', 'docCount', 'refreshDocsBtn', 'docList',
      'modeCard', 'modeDot', 'modeText', 'modeSub', 'openSettingsBtn', 'chatKbName', 'chatKbStats',
      'topKTag', 'menuToggleBtn', 'chatScroll', 'chatContent', 'scrollDownBtn', 'questionInput',
      'composer', 'sendBtn', 'inputCount', 'citeOverlay', 'citeDrawer', 'citeIndexBadge', 'citeBody',
      'citeViewDocBtn', 'citeCopyBtn', 'citeCloseBtn', 'kbFormModal', 'kbForm', 'kbFormEyebrow',
      'kbFormTitle', 'kbNameInput', 'kbDescInput', 'kbNameCount', 'kbDescCount', 'kbFormError', 'kbFormSubmit',
      'deleteKbModal', 'deleteKbName', 'deleteKbError', 'deleteKbConfirmBtn', 'pasteModal', 'pasteForm',
      'pasteTitleInput', 'pasteContentInput', 'pasteTitleCount', 'pasteCharCount', 'pasteFormError', 'pasteSubmitBtn',
      'deleteDocModal', 'deleteDocName', 'deleteDocError', 'deleteDocConfirmBtn', 'settingsModal', 'settingsForm',
      'settingsTabLlm', 'settingsTabRetrieval', 'settingsPanelLlm', 'settingsPanelRetrieval', 'settingsLoading',
      'settingsLoadError', 'settingsLoadErrorText', 'settingsRetryBtn', 'settingsPanels', 'llmBaseUrl', 'llmApiKey',
      'toggleKeyBtn', 'clearKeyBtn', 'keyStatusHint', 'llmModel', 'llmTemperature', 'llmTemperatureOut',
      'testConnectionBtn', 'testResult', 'retrievalTopK', 'retrievalTopKOut', 'retrievalChunkSize',
      'retrievalChunkSizeOut', 'retrievalChunkOverlap', 'retrievalChunkOverlapOut', 'retrievalMinScore',
      'retrievalMinScoreOut', 'overlapHint', 'settingsError', 'saveSettingsBtn', 'docPreviewModal',
      'docPreviewTitle', 'docPreviewBody', 'previewChunkCount', 'toastRegion'
    ];
    dom = {};
    ids.forEach((id) => { dom[id] = document.getElementById(id); });
    const missing = ids.filter((id) => !dom[id]);
    if (missing.length) {
      // 结构缺失属于部署错误，在控制台给出明确信息，避免静默失败。
      console.error('[知渊] 页面缺少必要元素：', missing.join(', '));
    }
  }

  function init() {
    cacheDom();
    if (!dom.app || !dom.chatContent) return;
    bindEvents();
    setSettingsTab('llm');
    updateKeyUi();
    autoResizeInput();
    updateComposerState();
    bootstrap({ first: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
