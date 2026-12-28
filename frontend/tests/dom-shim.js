/*
 * 知渊前端测试专用 · 极简 DOM 垫片（不是浏览器引擎，不参与生产构建）
 * ------------------------------------------------------------
 * 目的：在没有可用浏览器自动化环境时，用 Node 运行真实 app.js + 真实 Mock API，
 * 验证状态流转、事件委托、SSE 流式 UI、模态框、知识库/文档/设置等业务逻辑。
 * 局限：不计算 CSS 布局，不加载外部样式；样式与视觉需由真实浏览器联调验收。
 */
'use strict';

const UID = (() => { let n = 0; return () => 'n' + (++n); })();
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const REFLECTED = ['id', 'title', 'placeholder', 'href', 'name', 'rel', 'target', 'role', 'alt', 'for', 'cols', 'rows', 'min', 'max', 'step', 'accept', 'autocomplete'];
const SVG_NS = 'http://www.w3.org/2000/svg';

function camelToKebab(name) { return name.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase()); }
function kebabToCamel(name) { return name.replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase()); }
function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos|nbsp);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'amp') return '&';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower === 'nbsp') return '\u00a0';
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(parseInt(lower.slice(1), 10));
    return match;
  });
}
function escapeText(text) { return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escapeAttr(text) { return escapeText(text).replace(/"/g, '&quot;'); }
function splitTopLevel(text, delimiter) {
  const parts = [];
  let depthBracket = 0; let depthParen = 0; let quote = ''; let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket -= 1;
    else if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen -= 1;
    else if (ch === delimiter && depthBracket === 0 && depthParen === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

class Style {
  constructor() { this._props = {}; }
  setProperty(name, value) { this._props[name] = String(value); this[name] = String(value); }
  removeProperty(name) { delete this._props[name]; try { delete this[name]; } catch (_error) { /* ignore */ } }
  getPropertyValue(name) { return this._props[name] || ''; }
  get cssText() { return Object.keys(this._props).map((key) => key + ': ' + this._props[key]).join('; '); }
  set cssText(value) {
    this._props = {};
    String(value || '').split(';').forEach((piece) => {
      const idx = piece.indexOf(':');
      if (idx > 0) this.setProperty(piece.slice(0, idx).trim(), piece.slice(idx + 1).trim());
    });
  }
}

class DomEvent {
  constructor(type, init) {
    const data = init || {};
    this.type = type;
    this.bubbles = Boolean(data.bubbles);
    this.cancelable = Boolean(data.cancelable);
    this.defaultPrevented = false;
    this._stopped = false;
    this.target = null;
    this.currentTarget = null;
    for (const key of Object.keys(data)) {
      if (!(key in this)) this[key] = data[key];
    }
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this._stopped = true; }
  stopImmediatePropagation() { this._stopped = true; }
}

class ClassList {
  constructor(el) { this.el = el; }
  _list() { const value = this.el.getAttribute('class') || ''; return value.split(/\s+/).filter(Boolean); }
  _save(list) { this.el.setAttribute('class', Array.from(new Set(list)).join(' ')); }
  add(...names) { const list = this._list(); names.forEach((n) => { if (n && !list.includes(n)) list.push(n); }); this._save(list); }
  remove(...names) { this._save(this._list().filter((n) => !names.includes(n))); }
  contains(name) { return this._list().includes(name); }
  toggle(name, force) {
    const has = this.contains(name);
    const next = force === undefined ? !has : Boolean(force);
    if (next && !has) this.add(name);
    else if (!next && has) this.remove(name);
    return next;
  }
  get length() { return this._list().length; }
  toString() { return this.el.getAttribute('class') || ''; }
}

class Node {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument || null;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get children() { return this.childNodes.filter((node) => node.nodeType === 1); }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { const list = this.children; return list[list.length - 1] || null; }
  get nextSibling() { const p = this.parentNode; if (!p) return null; const i = p.childNodes.indexOf(this); return p.childNodes[i + 1] || null; }
  get previousSibling() { const p = this.parentNode; if (!p) return null; const i = p.childNodes.indexOf(this); return p.childNodes[i - 1] || null; }
  get nextElementSibling() { let n = this.nextSibling; while (n && n.nodeType !== 1) n = n.nextSibling; return n || null; }
  get isConnected() { let n = this; while (n) { if (n.nodeType === 9) return true; n = n.parentNode; } return false; }
  contains(node) { let n = node; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  appendChild(child) {
    if (!child) return child;
    if (child.nodeType === 11) {
      child.childNodes.slice().forEach((node) => this.appendChild(node));
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  append(...nodes) { nodes.forEach((node) => this.appendChild(typeof node === 'string' ? new Text(this.ownerDocument, node) : node)); }
  prepend(...nodes) {
    const first = this.firstChild;
    nodes.forEach((node) => this.insertBefore(typeof node === 'string' ? new Text(this.ownerDocument, node) : node, first));
  }
  insertBefore(node, reference) {
    if (!reference) return this.appendChild(node);
    if (node.nodeType === 11) {
      node.childNodes.slice().forEach((child) => this.insertBefore(child, reference));
      return node;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = this.childNodes.indexOf(reference);
    if (index < 0) return this.appendChild(node);
    node.parentNode = this;
    this.childNodes.splice(index, 0, node);
    return node;
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index < 0) throw new Error('Node.removeChild: not a child');
    this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  replaceChildren(...nodes) {
    this.childNodes.slice().forEach((child) => { child.parentNode = null; });
    this.childNodes = [];
    nodes.forEach((node) => this.appendChild(typeof node === 'string' ? new Text(this.ownerDocument, node) : node));
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  before(node) { if (this.parentNode) this.parentNode.insertBefore(typeof node === 'string' ? new Text(this.ownerDocument, node) : node, this); }
  after(node) {
    if (!this.parentNode) return;
    const next = this.nextSibling;
    this.parentNode.insertBefore(typeof node === 'string' ? new Text(this.ownerDocument, node) : node, next);
  }
  addEventListener(type, handler, options) {
    if (typeof handler !== 'function') return;
    const list = this._listeners.get(type) || [];
    if (list.some((item) => item.handler === handler)) return;
    list.push({ handler: handler, once: Boolean(options && options.once) });
    this._listeners.set(type, list);
  }
  removeEventListener(type, handler) {
    const list = this._listeners.get(type) || [];
    this._listeners.set(type, list.filter((item) => item.handler !== handler));
  }
  dispatchEvent(event) {
    const ev = typeof event === 'string' ? new DomEvent(event) : event;
    ev.target = this;
    const path = [];
    let node = this;
    while (node) { path.push(node); node = node.parentNode; }
    for (const current of path) {
      if (ev._stopped) break;
      ev.currentTarget = current;
      const list = (current._listeners.get(ev.type) || []).slice();
      for (const item of list) {
        if (item.once) current.removeEventListener(ev.type, item.handler);
        try { item.handler.call(current, ev); }
        catch (error) {
          const win = (this.ownerDocument || this).defaultView || (this.defaultView);
          if (win) win.__reportError(error); else throw error;
        }
        if (ev._stopped && ev.type === 'click') { /* 允许同元素后续监听器继续执行 */ }
      }
      if (!ev.bubbles) break;
    }
    return !ev.defaultPrevented;
  }
  cloneNode(deep) {
    let copy;
    if (this.nodeType === 3) copy = new Text(this.ownerDocument, this.data);
    else if (this.nodeType === 11) copy = new DocumentFragment(this.ownerDocument);
    else if (this.nodeType === 1) {
      copy = this.namespaceURI === SVG_NS ? new SVGElement(this.localName, this.ownerDocument) : new HTMLElement(this.localName, this.ownerDocument);
      for (const [key, value] of this._attrs) copy._attrs.set(key, value);
      if (this.tagName === 'TEMPLATE' && this.content) {
        copy.content = new DocumentFragment(this.ownerDocument);
        if (deep) this.content.childNodes.forEach((child) => copy.content.appendChild(child.cloneNode(true)));
      }
    } else copy = new Text(this.ownerDocument, '');
    if (deep && copy.childNodes && this.nodeType !== 3) this.childNodes.forEach((child) => copy.appendChild(child.cloneNode(true)));
    return copy;
  }
}

// 将选择器/查询方法混入 Node（Document、DocumentFragment、Element 都可使用）
const queryMethods = {
  querySelectorAll(selector) {
    const groups = parseSelectorGroups(selector);
    const result = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (matchesAny(child, groups)) result.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return result;
  },
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
};

function parseSelectorGroups(selector) {
  const cache = parseSelectorGroups._cache || (parseSelectorGroups._cache = new Map());
  if (cache.has(selector)) return cache.get(selector);
  const groups = splitTopLevel(String(selector), ',').map((part) => parseComplex(part.trim())).filter(Boolean);
  cache.set(selector, groups);
  return groups;
}
function parseComplex(selector) {
  const parts = [];
  let rest = selector.trim();
  let combinator = null;
  while (rest.length) {
    // 读取一个复合选择器（直到遇到组合符）
    let i = 0; let bracket = 0; let paren = 0; let quote = '';
    for (; i < rest.length; i += 1) {
      const ch = rest[i];
      if (quote) { if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '[') bracket += 1;
      else if (ch === ']') bracket -= 1;
      else if (ch === '(') paren += 1;
      else if (ch === ')') paren -= 1;
      else if (bracket === 0 && paren === 0 && (/\s/.test(ch) || ch === '>')) break;
    }
    const compound = rest.slice(0, i).trim();
    if (compound) parts.push({ compound: compound, comb: combinator });
    rest = rest.slice(i);
    let sawChild = false;
    while (rest.length && /[\s>]/.test(rest[0])) {
      if (rest[0] === '>') sawChild = true;
      rest = rest.slice(1);
    }
    if (!rest.length) break;
    combinator = sawChild ? '>' : ' ';
  }
  return parts.length ? parts : null;
}
function matchesAny(el, groups) { return groups.some((parts) => matchesComplex(el, parts, parts.length - 1)); }
function matchesComplex(el, parts, index) {
  if (!el || el.nodeType !== 1) return false;
  if (!matchesCompound(el, parts[index].compound)) return false;
  if (index === 0) return true;
  const previous = parts[index].comb;
  if (previous === '>') return matchesComplex(el.parentElement, parts, index - 1);
  let ancestor = el.parentElement;
  while (ancestor) {
    if (matchesComplex(ancestor, parts, index - 1)) return true;
    ancestor = ancestor.parentElement;
  }
  return false;
}
function parseCompound(compound) {
  const cache = parseCompound._cache || (parseCompound._cache = new Map());
  if (cache.has(compound)) return cache.get(compound);
  const result = { tag: null, id: null, classes: [], attrs: [], not: [] };
  let rest = compound.trim();
  const tagMatch = /^([a-zA-Z][\w-]*|\*)/.exec(rest);
  if (tagMatch) { if (tagMatch[1] !== '*') result.tag = tagMatch[1].toLowerCase(); rest = rest.slice(tagMatch[0].length); }
  while (rest.length) {
    let m;
    if ((m = /^#([\w-]+)/.exec(rest))) { result.id = m[1]; rest = rest.slice(m[0].length); continue; }
    if ((m = /^\.([\w-]+)/.exec(rest))) { result.classes.push(m[1]); rest = rest.slice(m[0].length); continue; }
    if ((m = /^\[([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]/.exec(rest))) {
      result.attrs.push({ name: m[1].toLowerCase(), value: m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : null });
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = /^:not\(/.exec(rest))) {
      let depth = 0; let quote = ''; let i = 4;
      for (; i < rest.length; i += 1) {
        const ch = rest[i];
        if (quote) { if (ch === quote) quote = ''; continue; }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '(') depth += 1;
        else if (ch === ')') { depth -= 1; if (depth === 0) break; }
      }
      const inner = rest.slice(5, i);
      result.not.push(inner);
      rest = rest.slice(i + 1);
      continue;
    }
    // 不支持的选择器（伪类等）：标记为不可能匹配
    result.unsupported = true;
    break;
  }
  cache.set(compound, result);
  return result;
}
function matchesCompound(el, compound) {
  const spec = parseCompound(compound);
  if (spec.unsupported) return false;
  if (spec.tag && el.localName !== spec.tag) return false;
  if (spec.id && el.getAttribute('id') !== spec.id) return false;
  for (const cls of spec.classes) if (!el.classList.contains(cls)) return false;
  for (const attr of spec.attrs) {
    if (!el.hasAttribute(attr.name)) return false;
    if (attr.value !== null && el.getAttribute(attr.name) !== attr.value) return false;
  }
  for (const negative of spec.not) if (matchesCompound(el, negative)) return false;
  return true;
}

class Text extends Node {
  constructor(doc, data) { super(3, doc); this.data = String(data == null ? '' : data); }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value == null ? '' : value); }
  get nodeValue() { return this.data; }
  set nodeValue(value) { this.data = String(value == null ? '' : value); }
}

class DocumentFragment extends Node {
  constructor(doc) { super(11, doc); }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
  set textContent(value) { this.childNodes.slice().forEach((child) => { child.parentNode = null; }); this.childNodes = []; if (value !== '' && value != null) this.appendChild(new Text(this.ownerDocument, value)); }
  get isConnected() { return false; }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
}
Object.assign(DocumentFragment.prototype, queryMethods);

class Element extends Node {
  constructor(tag, doc, namespaceURI) {
    super(1, doc);
    this.localName = String(tag).toLowerCase();
    this.namespaceURI = namespaceURI || 'http://www.w3.org/1999/xhtml';
    this.tagName = this.namespaceURI === SVG_NS ? String(tag) : String(tag).toUpperCase();
    this._attrs = new Map();
    this.style = new Style();
    this._value = undefined;
    this._scrollTop = 0;
    this._scrollHeight = null;
    this._clientHeight = null;
    const self = this;
    this.classList = new ClassList(this);
    this.dataset = new Proxy({}, {
      get(_target, prop) { if (typeof prop !== 'string') return undefined; const v = self.getAttribute('data-' + camelToKebab(prop)); return v === null ? undefined : v; },
      set(_target, prop, value) { self.setAttribute('data-' + camelToKebab(String(prop)), String(value)); return true; },
      deleteProperty(_target, prop) { self.removeAttribute('data-' + camelToKebab(String(prop))); return true; },
      ownKeys() { return Array.from(self._attrs.keys()).filter((k) => k.startsWith('data-')).map((k) => kebabToCamel(k.slice(5))); },
      getOwnPropertyDescriptor(_target, prop) { const attr = 'data-' + camelToKebab(String(prop)); return self._attrs.has(attr) ? { enumerable: true, configurable: true, value: self._attrs.get(attr) } : undefined; }
    });
  }
  getAttribute(name) { const key = String(name).toLowerCase(); return this._attrs.has(key) ? this._attrs.get(key) : null; }
  hasAttribute(name) { return this._attrs.has(String(name).toLowerCase()); }
  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const val = value === undefined || value === null ? '' : String(value);
    this._attrs.set(key, val);
    if (key === 'value' && this.tagName !== 'BUTTON') this._value = val;
    if (key === 'style') this.style.cssText = val;
  }
  removeAttribute(name) { this._attrs.delete(String(name).toLowerCase()); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(value) { if (value) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(value) { if (value) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
  get open() { return this.hasAttribute('open'); }
  set open(value) { if (value) this.setAttribute('open', ''); else this.removeAttribute('open'); }
  get selected() { return this.hasAttribute('selected'); }
  set selected(value) { if (value) this.setAttribute('selected', ''); else this.removeAttribute('selected'); }
  get checked() { return this.hasAttribute('checked'); }
  set checked(value) { if (value) this.setAttribute('checked', ''); else this.removeAttribute('checked'); }
  get required() { return this.hasAttribute('required'); }
  set required(value) { if (value) this.setAttribute('required', ''); else this.removeAttribute('required'); }
  get type() { return this.getAttribute('type') || (this.tagName === 'BUTTON' ? 'submit' : this.tagName === 'INPUT' ? 'text' : ''); }
  set type(value) { this.setAttribute('type', value); }
  get value() {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'TEXTAREA') return this.textContent;
    if (this.tagName === 'OUTPUT') return this.textContent;
    return this.getAttribute('value') || '';
  }
  set value(value) { this._value = String(value == null ? '' : value); }
  get tabIndex() {
    if (this.hasAttribute('tabindex')) { const n = parseInt(this.getAttribute('tabindex'), 10); return Number.isFinite(n) ? n : 0; }
    if (['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY'].includes(this.tagName)) return this.tagName === 'A' && !this.hasAttribute('href') ? -1 : 0;
    return -1;
  }
  set tabIndex(value) { this.setAttribute('tabindex', String(value)); }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
  set textContent(value) {
    this.childNodes.forEach((child) => { child.parentNode = null; });
    this.childNodes = [];
    const text = value == null ? '' : String(value);
    if (text !== '') this.appendChild(new Text(this.ownerDocument, text));
  }
  get innerHTML() { return this.childNodes.map(serializeNode).join(''); }
  set innerHTML(value) {
    this.childNodes.forEach((child) => { child.parentNode = null; });
    this.childNodes = [];
    parseHtmlInto(value == null ? '' : String(value), this, this.ownerDocument);
  }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(value) { this._scrollTop = Number(value) || 0; }
  get scrollHeight() { return this._scrollHeight != null ? this._scrollHeight : (this.tagName === 'TEXTAREA' ? Math.max(40, String(this.value).split('\n').length * 25 + 15) : 600); }
  set scrollHeight(value) { this._scrollHeight = Number(value); }
  get clientHeight() { return this._clientHeight != null ? this._clientHeight : (this.tagName === 'TEXTAREA' ? Math.max(40, parseFloat(this.style.height) || 40) : 600); }
  set clientHeight(value) { this._clientHeight = Number(value); }
  get scrollWidth() { return 600; }
  get offsetParent() { return this.parentElement; }
  getClientRects() {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.hidden || node.style.display === 'none') return [];
      node = node.parentNode;
    }
    return this.isConnected ? [{ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 }] : [];
  }
  getBoundingClientRect() { return this.getClientRects()[0] || { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }; }
  focus() {
    if (this.disabled) return;
    if (this.getClientRects().length === 0) return;
    if (this.ownerDocument) this.ownerDocument._setActive(this);
  }
  blur() { if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument._setActive(this.ownerDocument.body); }
  click() {
    if (this.disabled) return;
    const event = new DomEvent('click', { bubbles: true, cancelable: true });
    this.dispatchEvent(event);
    if (!event.defaultPrevented && this.tagName === 'BUTTON' && this.type === 'submit') {
      const form = this.closest('form');
      if (form) form.dispatchEvent(new DomEvent('submit', { bubbles: true, cancelable: true }));
    }
    if (!event.defaultPrevented && this.tagName === 'SUMMARY') {
      const details = this.closest('details');
      if (details) details.open = !details.open;
    }
    if (!event.defaultPrevented && this.tagName === 'INPUT' && this.type === 'checkbox') this.checked = !this.checked;
  }
  scrollTo(optionsOrX, y) {
    const top = typeof optionsOrX === 'object' && optionsOrX ? Number(optionsOrX.top) || 0 : Number(y) || 0;
    const max = Math.max(0, this.scrollHeight - this.clientHeight);
    this.scrollTop = Math.max(0, Math.min(max, top));
    this.dispatchEvent(new DomEvent('scroll', { bubbles: false }));
  }
  scrollIntoView() {}
  select() {}
  setSelectionRange() {}
  matches(selector) { return matchesAny(this, parseSelectorGroups(selector)); }
  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) { if (node.matches(selector)) return node; node = node.parentElement; }
    return null;
  }
  querySelector(selector) { return queryMethods.querySelector.call(this, selector); }
  querySelectorAll(selector) { return queryMethods.querySelectorAll.call(this, selector); }
}
for (const prop of REFLECTED) {
  Object.defineProperty(Element.prototype, prop, {
    get() { return this.getAttribute(prop) || ''; },
    set(value) { this.setAttribute(prop, value); },
    configurable: true
  });
}
function serializeNode(node) {
  if (node.nodeType === 3) return escapeText(node.data);
  if (node.nodeType !== 1) return node.childNodes.map(serializeNode).join('');
  const tag = node.localName;
  const attrs = Array.from(node._attrs.entries()).map(([key, value]) => value === '' ? ' ' + key : ' ' + key + '="' + escapeAttr(value) + '"').join('');
  if (VOID_TAGS.has(tag)) return '<' + tag + attrs + '>';
  return '<' + tag + attrs + '>' + node.childNodes.map(serializeNode).join('') + '</' + tag + '>';
}

class HTMLElement extends Element {
  constructor(tag, doc) { super(tag, doc, 'http://www.w3.org/1999/xhtml'); }
}
class SVGElement extends Element {
  constructor(tag, doc) { super(tag, doc, SVG_NS); }
}
class TemplateElement extends HTMLElement {
  constructor(doc) {
    super('template', doc);
    this.content = new DocumentFragment(doc);
  }
}

class Document extends Node {
  constructor() {
    super(9, null);
    this.ownerDocument = this;
    this.readyState = 'complete';
    this.defaultView = null;
    this.activeElement = null;
  }
  createElement(tag) { return String(tag).toLowerCase() === 'template' ? new TemplateElement(this) : new HTMLElement(tag, this); }
  createElementNS(ns, tag) { return ns === SVG_NS || String(ns).includes('svg') ? new SVGElement(tag, this) : new HTMLElement(tag, this); }
  createTextNode(data) { return new Text(this, data); }
  createDocumentFragment() { return new DocumentFragment(this); }
  getElementById(id) {
    const value = String(id);
    let found = null;
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (found) return;
        if (child.nodeType === 1) {
          if (child.getAttribute('id') === value) { found = child; return; }
          visit(child);
        }
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) { return queryMethods.querySelectorAll.call(this, selector); }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
  set textContent(value) { this.childNodes.slice().forEach((c) => { c.parentNode = null; }); this.childNodes = []; this.appendChild(new Text(this, value == null ? '' : String(value))); }
  _setActive(el) { this.activeElement = el || this.body || null; }
}
Object.assign(Document.prototype, queryMethods);
// Document 的 querySelectorAll 需要遍历到 documentElement 本身之外的子节点；Node.querySelectorAll 的实现已足够（从 childNodes 开始，含 html）。
// 覆盖为包含所有后代元素（含 documentElement）的实现：

function parseHtmlInto(html, root, doc) {
  const stack = [root];
  const append = (node) => {
    const top = stack[stack.length - 1];
    top.appendChild(node);
  };
  const containerOf = (node) => (node.tagName === 'TEMPLATE' && node.content ? node.content : node);
  html = String(html == null ? '' : html);
  let i = 0;
  const n = html.length;
  while (i < n) {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<!', i)) {
      const end = html.indexOf('>', i + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (html.startsWith('</', i)) {
      const end = html.indexOf('>', i + 2);
      if (end === -1) break;
      const name = html.slice(i + 2, end).trim().toLowerCase();
      for (let k = stack.length - 1; k >= 1; k -= 1) {
        if (stack[k].localName === name) { stack.length = k; break; }
      }
      i = end + 1;
      continue;
    }
    if (html[i] === '<' && /[a-zA-Z]/.test(html[i + 1] || '')) {
      // 找到标签结束的 >（忽略引号里的 >）
      let j = i + 1; let quote = '';
      while (j < n) {
        const ch = html[j];
        if (quote) { if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
        j += 1;
      }
      if (j >= n) break;
      let tagText = html.slice(i + 1, j);
      const selfClosing = /\/\s*$/.test(tagText);
      if (selfClosing) tagText = tagText.replace(/\/\s*$/, '').trimEnd();
      const nameMatch = /^([a-zA-Z][\w:-]*)/.exec(tagText);
      if (!nameMatch) { i = j + 1; continue; }
      const tagName = nameMatch[1].toLowerCase();
      const isSvg = tagName === 'svg' || stack.some((node) => node.namespaceURI === SVG_NS);
      let elNode;
      if (tagName === 'template') elNode = new TemplateElement(doc);
      else if (isSvg) elNode = new SVGElement(tagName, doc);
      else elNode = new HTMLElement(tagName, doc);
      const attrText = tagText.slice(nameMatch[0].length);
      const attrRe = /([^\s=\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrText))) {
        const attrName = am[1].toLowerCase();
        const raw = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : am[4] !== undefined ? am[4] : '';
        elNode.setAttribute(attrName, decodeEntities(raw));
        // 解析 HTML 里的内联样式（用于 hidden 等状态之外的显示判断）
      }
      if (tagName === 'template') {
        // 模板内容解析到 content 中，模板元素自身不挂载子节点
        root.ownerDocument; // no-op
        // 直接把模板节点挂到当前位置，并把其 content 作为新的解析容器
        append(elNode);
        if (!selfClosing) stack.push({ localName: 'template', tagName: 'TEMPLATE', content: elNode.content, appendChild: (child) => elNode.content.appendChild(child), namespaceURI: elNode.namespaceURI, nodeType: 1, _isVirtualTemplate: true });
        i = j + 1;
        continue;
      }
      append(elNode);
      if (!selfClosing && !VOID_TAGS.has(tagName)) stack.push(elNode);
      i = j + 1;
      continue;
    }
    // 文本节点
    let next = html.indexOf('<', i + 1);
    if (next === -1) next = n;
    const raw = html.slice(i, next);
    if (raw) append(new Text(doc, decodeEntities(raw)));
    i = next;
  }
}

function createDom(options) {
  const opts = options || {};
  const doc = new Document();
  const win = {};
  win.window = win;
  win.self = win;
  win.document = doc;
  win.Node = Node; win.Element = Element; win.HTMLElement = HTMLElement; win.SVGElement = SVGElement; win.DocumentFragment = DocumentFragment; win.Text = Text; win.Document = Document;
  win.Event = DomEvent; win.CustomEvent = DomEvent; win.MouseEvent = DomEvent; win.KeyboardEvent = DomEvent;
  win.console = console;
  win.setTimeout = setTimeout; win.clearTimeout = clearTimeout; win.setInterval = setInterval; win.clearInterval = clearInterval;
  win.requestAnimationFrame = (cb) => setTimeout(() => { try { cb(Date.now()); } catch (error) { win.__reportError(error); } }, 0);
  win.cancelAnimationFrame = (id) => clearTimeout(id);
  win.__errors = [];
  win.__reportError = (error) => { win.__errors.push(error && error.stack ? error.stack : String(error)); };
  win.getComputedStyle = (node) => ({
    lineHeight: node && node.id === 'questionInput' ? '24px' : '20px',
    maxHeight: node && node.id === 'questionInput' ? '213px' : 'none',
    display: node && node.style && node.style.display ? node.style.display : 'block'
  });
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  win.innerWidth = opts.width || 1440;
  win.innerHeight = opts.height || 920;
  win.devicePixelRatio = 1;
  win.isSecureContext = true;
  win.location = { href: opts.url || 'http://127.0.0.1:18761/', pathname: '/', origin: 'http://127.0.0.1:18761' };
  win.navigator = { userAgent: 'ZhiyuanTestDom/1.0', language: 'zh-CN', clipboard: { writeText: async (text) => { win.__clipboard = String(text); } } };
  win.localStorage = (() => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(String(key)) ? map.get(String(key)) : null),
      setItem: (key, value) => { map.set(String(key), String(value)); },
      removeItem: (key) => { map.delete(String(key)); },
      clear: () => map.clear(),
      _map: map
    };
  })();
  win._windowListeners = new Map();
  win.addEventListener = (type, handler) => {
    const list = win._windowListeners.get(type) || [];
    if (!list.some((h) => h === handler)) list.push(handler);
    win._windowListeners.set(type, list);
  };
  win.removeEventListener = (type, handler) => { win._windowListeners.set(type, (win._windowListeners.get(type) || []).filter((h) => h !== handler)); };
  win.dispatchEvent = (event) => {
    const ev = typeof event === 'string' ? new DomEvent(event) : event;
    ev.target = win;
    (win._windowListeners.get(ev.type) || []).slice().forEach((handler) => {
      try { handler.call(win, ev); } catch (error) { win.__reportError(error); }
    });
    return !ev.defaultPrevented;
  };
  win.AbortController = globalThis.AbortController;
  win.TextDecoder = globalThis.TextDecoder;
  win.FormData = globalThis.FormData;
  win.Blob = globalThis.Blob;
  win.File = globalThis.File || class File extends Blob { constructor(parts, name, opts) { super(parts, opts); this.name = name; } };
  win.URL = URL;
  win.encodeURIComponent = encodeURIComponent;
  win.decodeURIComponent = decodeURIComponent;
  doc.defaultView = win;
  // 解析完整 HTML
  parseHtmlInto(opts.html || '', doc, doc);
  doc.documentElement = doc.childNodes.find((n) => n.nodeType === 1 && n.localName === 'html') || null;
  doc.head = doc.documentElement ? doc.documentElement.querySelector('head') : null;
  doc.body = doc.documentElement ? doc.documentElement.querySelector('body') : null;
  doc._setActive(doc.body);
  const titleEl = doc.querySelector('title');
  doc.title = titleEl ? titleEl.textContent : '';
  return { window: win, document: doc, DomEvent: DomEvent };
}

module.exports = { createDom, DomEvent };
