/*
 * 知渊 · 自研 Markdown 渲染器
 * ---------------------------------
 * 零依赖、无 DOM 依赖，既可在浏览器中通过 window.ZYMarkdown 使用，
 * 也可在 Node 中 require 进行单元测试。
 *
 * 安全模型：先把整段文本中的 & < > " ' 全部转义，再解析 Markdown；
 * 唯一生成的原始 HTML 来自本文件里的受控模板。原始 HTML 标签不会被直通，
 * 链接只允许 http://、https://、mailto:，且始终带 noopener noreferrer。
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ZYMarkdown = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var TOKEN_SOURCE = '\\u0000ZY(\\d+)\\u0000';
  var SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;
  var CITE_RE = /\[(0?[1-9]|[1-9]\d)\]/g;

  /** 转义五个 HTML 敏感字符；所有用户输入在进入解析前都要经过这里。 */
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function makeContext() {
    return { tokens: [] };
  }

  /** 把一段已完成的 HTML 存入 token 表，返回不会被后续 Markdown 规则改写的占位符。 */
  function token(ctx, html) {
    var index = ctx.tokens.push(html) - 1;
    return '\u0000ZY' + index + '\u0000';
  }

  /** 循环还原占位符，允许 token 内部嵌套其它 token（例如加粗中的行内代码）。 */
  function restore(text, ctx) {
    var out = text;
    var guard = 0;
    var re;
    do {
      re = new RegExp(TOKEN_SOURCE, 'g');
      out = out.replace(re, function (_match, index) {
        var value = ctx.tokens[Number(index)];
        return value == null ? '' : value;
      });
      guard += 1;
    } while (re.test(out) && guard < 80);
    // 兜底：清掉不可能再解析的占位符，绝不把控制字符带进 DOM。
    return out.replace(new RegExp(TOKEN_SOURCE, 'g'), '');
  }

  function applyStrong(escaped, ctx) {
    var out = escaped.replace(/\*\*([^\n]+?)\*\*(?!\*)/g, function (_match, inner) {
      return token(ctx, '<strong>' + applyEm(applyStrong(inner, ctx), ctx) + '</strong>');
    });
    out = out.replace(/(^|[^\w])__([^_\n]+?)__(?![\w_])/g, function (match, prefix, inner) {
      if (!inner) return match;
      return prefix + token(ctx, '<strong>' + applyEm(applyStrong(inner, ctx), ctx) + '</strong>');
    });
    return out;
  }

  function applyEm(escaped, ctx) {
    var out = escaped.replace(/\*([^*\n]+?)\*/g, function (_match, inner) {
      return token(ctx, '<em>' + inner + '</em>');
    });
    out = out.replace(/(^|[^\w])_([^_\n]+?)_(?![\w])/g, function (match, prefix, inner) {
      if (!inner) return match;
      return prefix + token(ctx, '<em>' + inner + '</em>');
    });
    return out;
  }

  /**
   * 处理一行/一段已经转义的文本。
   * 处理顺序：行内代码 → 链接 → 引用标记 → 强调 → 换行 → 还原 token。
   * 这样能保证代码与链接内部不会误伤 [n]、* 等字符。
   */
  function formatEscaped(escaped, ctx, options) {
    var opts = options || {};

    // 1) 行内代码
    var out = escaped.replace(/(`+)([^\n]*?)\1/g, function (_match, _ticks, code) {
      var content = code;
      if (content.length >= 2 && content.charAt(0) === ' ' && content.charAt(content.length - 1) === ' ' && /[^ ]/.test(content)) {
        content = content.slice(1, -1);
      }
      return token(ctx, '<code>' + content + '</code>');
    });

    // 2) 链接（以及不支持的图片语法：按字面显示，不加载外链）
    out = out.replace(/(!?)\[([^\]\n]+)\]\(([^()\s]+)\)/g, function (match, bang, label, url) {
      if (bang === '!') {
        return token(ctx, match);
      }
      var safe = SAFE_LINK.test(url);
      if (!safe) {
        return token(ctx, match);
      }
      var inner = formatEscaped(label, ctx, { inLink: true, citations: false });
      return token(ctx, '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + inner + '</a>');
    });

    // 3) 引用标记：只处理 1–99 的纯数字方括号，且不在链接或代码内
    if (ctx.citations && !opts.inLink) {
      out = out.replace(CITE_RE, function (_match, digits) {
        var number = String(Number(digits));
        return token(ctx, '<button class="cite-ref" data-cite="' + number + '" type="button" aria-label="查看引用 ' + number + '">' + number + '</button>');
      });
    }

    // 4) 粗体与斜体
    out = applyEm(applyStrong(out, ctx), ctx);

    // 5) 段内换行（解析器以单个 \n 表示软换行）
    out = out.replace(/\n/g, '<br>');

    return restore(out, ctx);
  }

  function formatInline(raw, ctx) {
    return formatEscaped(escapeHtml(raw), ctx, {});
  }

  function isBlank(line) {
    return !line || !line.trim();
  }

  function getIndent(line) {
    var m = /^[ \t]*/.exec(line);
    if (!m) return 0;
    var spaces = 0;
    for (var i = 0; i < m[0].length; i += 1) {
      spaces += m[0].charAt(i) === '\t' ? 4 : 1;
    }
    return spaces;
  }

  function matchFenceOpen(line) {
    var m = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/.exec(line);
    if (!m) return null;
    if (m[1].charAt(0) === '`' && m[2].indexOf('`') !== -1) return null;
    var info = m[2].trim().split(/\s+/)[0] || '';
    return { char: m[1].charAt(0), length: m[1].length, info: info };
  }

  function isFenceClose(line, fence) {
    var m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (!m) return false;
    return m[1].charAt(0) === fence.char && m[1].length >= fence.length;
  }

  function renderCodeBlock(lines, fence) {
    var rawLang = fence.info || '';
    var lang = /^[A-Za-z0-9_+#.-]{1,24}$/.test(rawLang) ? rawLang : '';
    var display = lang || 'CODE';
    var code = escapeHtml(lines.join('\n'));
    return (
      '<div class="md-code">' +
        '<div class="md-code-head">' +
          '<span class="md-code-lang">' + display + '</span>' +
          '<button type="button" class="md-copy" aria-label="复制代码片段">复制</button>' +
        '</div>' +
        '<pre><code' + (lang ? ' class="language-' + lang + '"' : '') + '>' + code + '</code></pre>' +
      '</div>'
    );
  }

  function matchHeading(line) {
    var m = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (!m) return null;
    return { level: m[1].length, content: m[2].replace(/[ \t]+#+$/, '') };
  }

  function isHr(line) {
    return /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
  }

  function matchQuote(line) {
    return /^ {0,3}>[ \t]?(.*)$/.exec(line);
  }

  function matchListItem(line) {
    var m = /^([ \t]*)([-*+]|\d+[.)])[ \t]+(.*)$/.exec(line);
    if (!m) return null;
    var indent = getIndent(line);
    return {
      indent: indent,
      ordered: /\d/.test(m[2]),
      marker: m[2],
      content: m[3]
    };
  }

  function splitTableRow(line) {
    var s = line.trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|' && s.charAt(s.length - 2) !== '\\') s = s.slice(0, -1);
    return s.split('|').map(function (cell) { return cell.trim(); });
  }

  function isTableDelimiter(line) {
    if (line.indexOf('|') === -1) return false;
    if (!/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/.test(line)) return false;
    return splitTableRow(line).every(function (cell) {
      return /^:?-{3,}:?$/.test(cell);
    });
  }

  function isTableStart(lines, index) {
    if (index + 1 >= lines.length) return false;
    if (lines[index].indexOf('|') === -1) return false;
    if (!isTableDelimiter(lines[index + 1])) return false;
    var header = splitTableRow(lines[index]);
    var delim = splitTableRow(lines[index + 1]);
    return header.length > 0 && header.length === delim.length;
  }

  function renderTable(lines, start, ctx) {
    var headerCells = splitTableRow(lines[start]);
    var delimCells = splitTableRow(lines[start + 1]);
    var aligns = delimCells.map(function (cell) {
      var left = cell.charAt(0) === ':';
      var right = cell.charAt(cell.length - 1) === ':';
      if (left && right) return 'center';
      if (right) return 'right';
      return '';
    });
    function cellHtml(content, tag, align) {
      var attr = align ? ' style="text-align:' + align + '"' : '';
      return '<' + tag + attr + '>' + formatInline(content, ctx) + '</' + tag + '>';
    }
    var html = '<div class="md-table-wrap"><table><thead><tr>';
    html += headerCells.map(function (cell, i) { return cellHtml(cell, 'th', aligns[i]); }).join('');
    html += '</tr></thead><tbody>';
    var i = start + 2;
    while (i < lines.length && !isBlank(lines[i]) && lines[i].indexOf('|') !== -1 && !isHr(lines[i])) {
      var cells = splitTableRow(lines[i]);
      var row = [];
      for (var c = 0; c < headerCells.length; c += 1) {
        row.push(cellHtml(cells[c] || '', 'td', aligns[c]));
      }
      html += '<tr>' + row.join('') + '</tr>';
      i += 1;
    }
    html += '</tbody></table></div>';
    return { html: html, next: i };
  }

  function startsBlock(lines, index) {
    var line = lines[index];
    if (matchFenceOpen(line)) return true;
    if (matchHeading(line)) return true;
    if (isHr(line)) return true;
    if (matchQuote(line)) return true;
    if (isTableStart(lines, index)) return true;
    if (matchListItem(line)) return true;
    return false;
  }

  function parseList(lines, start, ctx) {
    var first = matchListItem(lines[start]);
    if (!first) return { html: '', next: start };
    var baseIndent = first.indent;
    var ordered = first.ordered;
    var tag = ordered ? 'ol' : 'ul';
    var html = '<' + tag + '>';
    var i = start;

    while (i < lines.length) {
      // 跳过一个或多个空行（松散列表），但只在后面仍属于当前列表时这样做。
      var probe = i;
      while (probe < lines.length && isBlank(lines[probe])) probe += 1;
      if (probe >= lines.length) break;
      var nextItem = matchListItem(lines[probe]);
      if (!nextItem || nextItem.indent < baseIndent) break;
      if (nextItem.indent === baseIndent && (nextItem.ordered !== ordered || nextItem.indent !== baseIndent)) break;
      if (nextItem.indent > baseIndent) break;
      i = probe;

      var item = matchListItem(lines[i]);
      if (!item || item.indent !== baseIndent || item.ordered !== ordered) break;
      var content = item.content;
      var childHtml = '';
      i += 1;

      while (i < lines.length) {
        var line = lines[i];
        if (isBlank(line)) {
          var look = i + 1;
          while (look < lines.length && isBlank(lines[look])) look += 1;
          if (look < lines.length) {
            var afterBlankItem = matchListItem(lines[look]);
            if (afterBlankItem && afterBlankItem.indent > baseIndent) {
              i = look;
              continue;
            }
            if (!afterBlankItem && getIndent(lines[look]) > baseIndent) {
              i = look;
              continue;
            }
          }
          break;
        }
        var nested = matchListItem(line);
        if (nested) {
          if (nested.indent > baseIndent) {
            var sub = parseList(lines, i, ctx);
            if (sub.html) {
              childHtml += sub.html;
              i = sub.next;
              continue;
            }
          }
          break;
        }
        if (isHr(line) && getIndent(line) <= baseIndent) break;
        if (getIndent(line) > baseIndent) {
          content += '\n' + line.trim();
          i += 1;
          continue;
        }
        if (!startsBlock(lines, i)) {
          content += '\n' + line.trim();
          i += 1;
          continue;
        }
        break;
      }

      html += '<li>' + formatInline(content, ctx) + childHtml + '</li>';
    }

    html += '</' + tag + '>';
    return { html: html, next: i };
  }

  function renderBlocks(lines, ctx) {
    var html = '';
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (isBlank(line)) {
        i += 1;
        continue;
      }

      var fence = matchFenceOpen(line);
      if (fence) {
        var codeLines = [];
        i += 1;
        while (i < lines.length && !isFenceClose(lines[i], fence)) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1; // 跳过闭合围栏；未闭合时自然到达文末
        html += renderCodeBlock(codeLines, fence);
        continue;
      }

      var heading = matchHeading(line);
      if (heading) {
        html += '<h' + heading.level + '>' + formatInline(heading.content, ctx) + '</h' + heading.level + '>';
        i += 1;
        continue;
      }

      if (isHr(line)) {
        html += '<hr>';
        i += 1;
        continue;
      }

      if (matchQuote(line)) {
        var quoteLines = [];
        while (i < lines.length) {
          var quoted = matchQuote(lines[i]);
          if (!quoted) break;
          quoteLines.push(quoted[1]);
          i += 1;
        }
        html += '<blockquote>' + renderBlocks(quoteLines, ctx) + '</blockquote>';
        continue;
      }

      if (isTableStart(lines, i)) {
        var table = renderTable(lines, i, ctx);
        html += table.html;
        i = table.next;
        continue;
      }

      if (matchListItem(line)) {
        var list = parseList(lines, i, ctx);
        if (list.next > i) {
          html += list.html;
          i = list.next;
          continue;
        }
      }

      // 段落：收集连续的非块起始行；段内单个换行转为 <br>。
      var paragraph = [];
      while (i < lines.length && !isBlank(lines[i])) {
        if (paragraph.length > 0 && startsBlock(lines, i)) break;
        paragraph.push(lines[i]);
        i += 1;
      }
      if (paragraph.length > 0) {
        html += '<p>' + formatInline(paragraph.join('\n'), ctx) + '</p>';
      } else {
        // 理论上不可达；保留推进保证解析器一定终止。
        html += '<p>' + formatInline(line, ctx) + '</p>';
        i += 1;
      }
    }
    return html;
  }

  /**
   * 把 Markdown 文本渲染为安全的 HTML 字符串。
   * @param {string} text
   * @returns {string}
   */
  function renderMarkdown(text) {
    if (text == null) return '';
    var source = String(text).replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
    source = source.replace(/^\n+/, '').replace(/\n+$/, '');
    if (!source.trim()) return '';
    var ctx = makeContext();
    ctx.citations = true;
    return renderBlocks(source.split('\n'), ctx);
  }

  return {
    renderMarkdown: renderMarkdown,
    escapeHtml: escapeHtml
  };
});
