/*
 * 生成静态视觉验收页（仅测试用）：用真实 app.js + Mock API 在 DOM 垫片中走到特定状态，
 * 再把当前 DOM 序列化为内联样式、无脚本的静态 HTML，供设计工作台 look_design / check_design 截图。
 * 运行：node frontend/tests/make-visual-fixtures.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { createDom, DomEvent } = require('./dom-shim.js');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(__dirname, 'visual');
const BASE = process.env.ZY_MOCK_URL || 'http://127.0.0.1:18761';
const realFetch = globalThis.fetch.bind(globalThis);
const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function esc(text) { return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escAttr(text) { return esc(text).replace(/"/g, '&quot;'); }
function kebab(name) { return name.startsWith('--') ? name : name.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase()); }
function styleText(style) {
  if (!style) return '';
  const out = new Map();
  for (const [key, value] of Object.entries(style._props || {})) out.set(key, String(value));
  for (const key of Object.keys(style)) {
    if (key === '_props') continue;
    const value = style[key];
    if (typeof value === 'string' || typeof value === 'number') out.set(kebab(key), String(value));
  }
  return Array.from(out.entries()).map(([key, value]) => key + ': ' + value).join('; ');
}
function serializeNode(node) {
  if (node.nodeType === 3) return esc(node.data);
  if (node.nodeType === 11) return node.childNodes.map(serializeNode).join('');
  if (node.nodeType !== 1) return '';
  const tag = node.localName;
  if (tag === 'script') return '';
  const attrs = new Map(node._attrs);
  const style = styleText(node.style);
  if (style) attrs.set('style', style); else attrs.delete('style');
  if (tag === 'input' && node._value !== undefined) attrs.set('value', node._value);
  const attrText = Array.from(attrs.entries()).map(([key, value]) => value === '' ? ' ' + key : ' ' + key + '="' + escAttr(value) + '"').join('');
  if (VOID.has(tag)) return '<' + tag + attrText + '>';
  if (tag === 'template') return '<template' + attrText + '></template>';
  if (tag === 'textarea') return '<textarea' + attrText + '>' + esc(node.value) + '</textarea>';
  return '<' + tag + attrText + '>' + node.childNodes.map(serializeNode).join('') + '</' + tag + '>';
}

async function resetMock() { await realFetch(BASE + '/__test/reset', { method: 'POST' }); }

async function boot(options) {
  const opts = options || {};
  await resetMock();
  const width = opts.width || 1440;
  const height = opts.height || 920;
  const env = createDom({ html: htmlSrc, width: width, height: height, url: BASE + '/' });
  const win = env.window;
  const doc = env.document;
  const errors = [];
  let offline = Boolean(opts.offline);
  const ctx = {
    window: win, document: doc, navigator: win.navigator,
    console: { log() {}, info() {}, debug() {}, warn() {}, error: (...args) => errors.push(args.join(' ')) },
    setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval,
    AbortController: globalThis.AbortController, TextDecoder: globalThis.TextDecoder, FormData: globalThis.FormData,
    Blob: globalThis.Blob, File: win.File, URL: URL, encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent,
    Node: win.Node, Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement,
    DocumentFragment: win.DocumentFragment, Text: win.Text, Event: DomEvent, KeyboardEvent: DomEvent, MouseEvent: DomEvent,
    innerWidth: width, innerHeight: height, isSecureContext: true, getComputedStyle: win.getComputedStyle, matchMedia: win.matchMedia,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame, localStorage: win.localStorage
  };
  ctx.fetch = async (url, init) => {
    const target = String(url);
    const method = (init && init.method) || 'GET';
    if (target.startsWith('/api/') && offline) throw new TypeError('Failed to fetch (simulated offline)');
    return realFetch(/^https?:/i.test(target) ? target : BASE + target, init);
  };
  vm.createContext(ctx);
  for (const file of ['markdown.js', 'sse.js', 'app.js']) {
    new vm.Script(fs.readFileSync(path.join(ROOT, file), 'utf8'), { filename: file }).runInContext(ctx);
  }
  const appEl = doc.getElementById('app');
  const start = Date.now();
  while (appEl.dataset.ready !== 'true') { if (Date.now() - start > 9000) throw new Error('boot timeout'); await sleep(30); }
  await sleep(640);
  return { env: env, win: win, doc: doc, ctx: ctx, errors: errors, setOffline: (value) => { offline = Boolean(value); } };
}

async function waitFor(fn, label, timeout) {
  const start = Date.now();
  while (Date.now() - start < (timeout || 9000)) {
    if (await fn()) return;
    await sleep(30);
  }
  throw new Error('waitFor timeout: ' + label);
}

function writeFixture(app, name) {
  fs.mkdirSync(OUT, { recursive: true });
  const doc = app.doc;
  const bodyChildren = doc.body.childNodes.map(serializeNode).join('');
  const bodyAttrs = new Map(doc.body._attrs);
  const bodyStyle = styleText(doc.body.style);
  if (bodyStyle) bodyAttrs.set('style', bodyStyle);
  const attrText = Array.from(bodyAttrs.entries()).map(([k, v]) => v === '' ? ' ' + k : ' ' + k + '="' + escAttr(v) + '"').join('');
  const html = '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="color-scheme" content="light">\n<meta name="dsh-design" content="web">\n<title>知渊 · ' + name + '（视觉验收静态快照）</title>\n<style>\n' + cssSrc + '\n</style>\n</head>\n<body' + attrText + '>' + bodyChildren + '</body>\n</html>\n';
  const file = path.join(OUT, name + '.html');
  fs.writeFileSync(file, html, 'utf8');
  console.log('  wrote ' + path.relative(ROOT, file));
  return file;
}

function cleanToasts(app) {
  const region = app.doc.getElementById('toastRegion');
  while (region.firstChild) region.firstChild.remove();
}

async function click(doc, selector) {
  const el = doc.querySelector(selector);
  if (!el) throw new Error('missing click target: ' + selector);
  el.click();
}

(async () => {
  console.log('Generating visual fixtures...');

  // ── 桌面：欢迎 → 对话 → 引用抽屉 → 文档预览 → 设置 → 浮层弹窗 ──
  let app = await boot({ width: 1440, height: 920 });
  writeFixture(app, 'welcome');

  await click(app.doc, '.prompt-card');
  await waitFor(() => {
    const list = app.doc.querySelectorAll('.message--assistant');
    const last = list[list.length - 1];
    return last && last.querySelector('.msg-actions') && last.querySelectorAll('.citation-card').length >= 2;
  }, 'conversation done');
  await sleep(120);
  cleanToasts(app);
  writeFixture(app, 'conversation');

  const ref = app.doc.querySelector('.message--assistant .md-body .cite-ref');
  ref.click();
  await waitFor(() => !app.doc.getElementById('citeDrawer').hidden && /^字符范围 \d+ – \d+$/.test(app.doc.getElementById('citeRangeText').textContent), 'citation drawer', 5000);
  await sleep(380);
  writeFixture(app, 'citation-drawer');

  app.doc.dispatchEvent(new DomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(60);
  app.doc.querySelector('.doc-main').click();
  await waitFor(() => !app.doc.getElementById('docPreviewModal').hidden && Boolean(app.doc.querySelector('#docPreviewBody .preview-text')), 'doc preview', 5000);
  await sleep(300);
  writeFixture(app, 'doc-preview-full');
  await click(app.doc, '#docPreviewModal [data-preview-tab="chunks"]');
  await waitFor(() => app.doc.querySelectorAll('#docPreviewBody .chunk-item').length > 0, 'doc chunks');
  await sleep(120);
  writeFixture(app, 'doc-preview-chunks');
  app.doc.dispatchEvent(new DomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(80);

  await click(app.doc, '#openSettingsBtn');
  await waitFor(() => !app.doc.getElementById('settingsModal').hidden && app.doc.getElementById('settingsLoading').hidden && app.doc.activeElement === app.doc.getElementById('llmBaseUrl'), 'settings loaded', 5000);
  await sleep(300);
  writeFixture(app, 'settings-llm');
  await click(app.doc, '#settingsTabRetrieval');
  await sleep(120);
  writeFixture(app, 'settings-retrieval');
  app.doc.dispatchEvent(new DomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(80);

  await click(app.doc, '#kbPickerBtn');
  await sleep(120);
  writeFixture(app, 'kb-popover');
  await click(app.doc, '#kbList .kb-option');
  await sleep(80);
  app.doc.getElementById('kbMoreBtn').click();
  await sleep(100);
  await click(app.doc, '#kbActionsPopover [data-kb-action="delete"]');
  await sleep(300);
  writeFixture(app, 'delete-kb');
  app.doc.dispatchEvent(new DomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(80);

  await click(app.doc, '#pasteTextBtn');
  await sleep(300);
  writeFixture(app, 'paste-modal');
  app.doc.dispatchEvent(new DomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(80);

  // ── 桌面：空库欢迎态与错误态 ──
  app = await boot({ width: 1440, height: 920 });
  await click(app.doc, '#kbPickerBtn');
  await sleep(100);
  const emptyOption = app.doc.querySelectorAll('#kbList .kb-option').find((el) => el.querySelector('.kb-option-name').textContent === '空白资料库');
  emptyOption.click();
  await waitFor(() => app.doc.getElementById('chatKbName').textContent === '空白资料库' && app.doc.querySelector('.welcome-empty-tip'), 'empty kb');
  await sleep(200);
  writeFixture(app, 'empty-kb');

  app = await boot({ width: 1440, height: 920, offline: true });
  await sleep(100);
  writeFixture(app, 'fatal-error');

  // ── 移动端（390px）──
  app = await boot({ width: 390, height: 844 });
  await click(app.doc, '#menuToggleBtn');
  await sleep(420);
  writeFixture(app, 'mobile-sidebar');

  app = await boot({ width: 390, height: 844 });
  await click(app.doc, '.prompt-card');
  await waitFor(() => {
    const list = app.doc.querySelectorAll('.message--assistant');
    const last = list[list.length - 1];
    return last && last.querySelector('.msg-actions');
  }, 'mobile conversation done');
  await sleep(120);
  cleanToasts(app);
  writeFixture(app, 'mobile-conversation');

  const mobileRef = app.doc.querySelector('.message--assistant .md-body .cite-ref');
  mobileRef.click();
  await waitFor(() => !app.doc.getElementById('citeDrawer').hidden && /^字符范围 \d+ – \d+$/.test(app.doc.getElementById('citeRangeText').textContent), 'mobile citation drawer', 5000);
  await sleep(380);
  writeFixture(app, 'mobile-citation-drawer');
  app.doc.dispatchEvent(new DomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(80);
  app.doc.getElementById('openSettingsBtn').click();
  await waitFor(() => !app.doc.getElementById('settingsModal').hidden && app.doc.getElementById('settingsLoading').hidden, 'mobile settings', 5000);
  await sleep(300);
  writeFixture(app, 'mobile-settings');
  app.doc.dispatchEvent(new DomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(80);
  app.doc.querySelector('.doc-main').click();
  await waitFor(() => !app.doc.getElementById('docPreviewModal').hidden && Boolean(app.doc.querySelector('#docPreviewBody .preview-text')), 'mobile doc preview', 5000);
  await sleep(300);
  writeFixture(app, 'mobile-doc-preview');

  console.log('Visual fixtures generated in ' + path.relative(process.cwd(), OUT));
  await resetMock();
})().catch((error) => { console.error(error); process.exit(1); });
