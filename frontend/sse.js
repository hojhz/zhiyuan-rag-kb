/*
 * 知渊 · 极简 SSE 解析器（UMD，无 DOM 依赖）
 * ------------------------------------------------------------
 * 处理 text/event-stream 的增量解析：
 *   - 按行缓冲，兼容 LF / CRLF / CR，跨 chunk 的换行与多字节字符；
 *   - 空行派发事件，`:` 开头为注释，支持多行 data: 拼接；
 *   - data 优先按 JSON 解析，失败时以原始字符串交给回调；
 *   - feed() 可被任意切分，end() 冲刷结尾未闭合的事件。
 * 用法：
 *   const parser = ZYSse.createParser({ onEvent(name, payload) {} });
 *   parser.feed(decoder.decode(value, { stream: true }));
 *   parser.end();
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ZYSse = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  function createParser(options) {
    var opts = options || {};
    var onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : function () {};
    var onError = typeof opts.onError === 'function' ? opts.onError : null;
    var buffer = '';
    var eventName = '';
    var dataLines = [];
    var finished = false;
    var atStart = true;

    function dispatch() {
      if (dataLines.length === 0) {
        eventName = '';
        return;
      }
      var raw = dataLines.join('\n');
      var name = eventName || 'message';
      eventName = '';
      dataLines = [];
      var payload = raw;
      if (raw) {
        try { payload = JSON.parse(raw); } catch (_error) { payload = raw; }
      } else {
        payload = {};
      }
      try {
        onEvent(name, payload);
      } catch (error) {
        if (onError) onError(error);
        else throw error;
      }
    }

    function handleLine(line) {
      if (line === '') {
        dispatch();
        return;
      }
      if (line.charAt(0) === ':') return; // 注释 / keep-alive
      var colon = line.indexOf(':');
      var field;
      var value;
      if (colon === -1) {
        field = line;
        value = '';
      } else {
        field = line.slice(0, colon);
        value = line.slice(colon + 1);
        if (value.charAt(0) === ' ') value = value.slice(1);
      }
      if (field === 'event') eventName = value;
      else if (field === 'data') dataLines.push(value);
      // id / retry 及其它字段与当前前端协议无关，忽略。
    }

    function findLineEnd(text) {
      for (var i = 0; i < text.length; i += 1) {
        var code = text.charCodeAt(i);
        if (code === 10 || code === 13) return i;
      }
      return -1;
    }

    function drain(final) {
      var index;
      while ((index = findLineEnd(buffer)) !== -1) {
        var ch = buffer.charAt(index);
        // 结尾的 \r 可能只是 CRLF 的前半段：非最终冲刷时等待下一个 chunk。
        if (ch === '\r' && index === buffer.length - 1 && !final) break;
        var newlineLength = 1;
        if (ch === '\r' && buffer.charAt(index + 1) === '\n') newlineLength = 2;
        var line = buffer.slice(0, index);
        buffer = buffer.slice(index + newlineLength);
        handleLine(line);
      }
      if (final) {
        if (buffer.length) {
          handleLine(buffer);
          buffer = '';
        }
        dispatch();
        finished = true;
      }
    }

    function feed(chunk) {
      if (finished) return;
      var text = chunk == null ? '' : String(chunk);
      if (!text) return;
      if (atStart) {
        text = text.replace(/^\uFEFF/, '');
        atStart = false;
      }
      buffer += text;
      drain(false);
    }

    function end() {
      if (finished) return;
      drain(true);
    }

    return { feed: feed, end: end };
  }

  return { createParser: createParser };
});
