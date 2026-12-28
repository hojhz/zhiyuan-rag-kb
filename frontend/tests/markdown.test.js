/*
 * 知渊 Markdown 渲染器断言测试（无第三方依赖）
 * 运行：node frontend/tests/markdown.test.js
 */
'use strict';

const assert = require('node:assert/strict');
const { renderMarkdown } = require('../markdown.js');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok  ' + name);
  } catch (error) {
    console.error('FAIL  ' + name);
    throw error;
  }
}

console.log('ZYMarkdown renderer checks');

check('空值与空白输入返回空字符串', () => {
  assert.equal(renderMarkdown(''), '');
  assert.equal(renderMarkdown(null), '');
  assert.equal(renderMarkdown('   \n\t '), '');
});

check('原始 <script> 标签被完整转义', () => {
  const html = renderMarkdown('<script>alert("x")</script>');
  assert.ok(!/<script/i.test(html), html);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'), html);
});

check('<img onerror> 不会形成真实标签或事件属性', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)>');
  assert.ok(!/<img/i.test(html), html);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), html);
});

check('强调语法内嵌 XSS 仍被转义', () => {
  const html = renderMarkdown('**<img src=x onerror=alert(1)>**');
  assert.ok(html.includes('<strong>&lt;img src=x onerror=alert(1)&gt;</strong>'), html);
  assert.ok(!/<img/i.test(html), html);
});

check('引用标记 [1] [2] [12] 转为可点击按钮，非 1–99 保持字面', () => {
  const html = renderMarkdown('结论一[1]，结论二[2]，综合[12]，数组[0]与[100]。');
  assert.ok(html.includes('class="cite-ref" data-cite="1" type="button" aria-label="查看引用 1">1</button>'), html);
  assert.ok(html.includes('data-cite="2"'), html);
  assert.ok(html.includes('data-cite="12"'), html);
  assert.ok(!html.includes('data-cite="0"'), html);
  assert.ok(!html.includes('data-cite="100"'), html);
  assert.ok(html.includes('[0]') && html.includes('[100]'), html);
});

check('粗体内的引用标记也能转换，强调标签完整', () => {
  const html = renderMarkdown('**重点结论 [3]** 后续');
  assert.ok(html.includes('<strong>重点结论 <button class="cite-ref" data-cite="3"'), html);
  assert.ok(html.includes('</button></strong> 后续'), html);
});

check('Markdown 链接只允许安全协议并新窗口打开', () => {
  const html = renderMarkdown('[OpenAI](https://openai.com/docs) 与 [邮件](mailto:hi@example.com) 与 [本地](http://127.0.0.1:18760/)');
  assert.equal((html.match(/<a /g) || []).length, 3, html);
  assert.ok(html.includes('<a href="https://openai.com/docs" target="_blank" rel="noopener noreferrer">OpenAI</a>'), html);
  assert.ok(html.includes('<a href="mailto:hi@example.com" target="_blank" rel="noopener noreferrer">邮件</a>'), html);
});

check('javascript: 与 data: 链接不生成 href', () => {
  const html = renderMarkdown('[点我](javascript:alert(1)) 与 [数据](data:text/html,<script>alert(1)</script>)');
  assert.ok(!/href/i.test(html), html);
  assert.ok(!/<script/i.test(html), html);
  assert.ok(html.includes('javascript:alert(1)'), html);
});

check('链接文字中的 HTML 被转义，链接文字不误转引用', () => {
  const html = renderMarkdown('[<b>x</b>](https://example.com) 和 [1](https://example.com/one)');
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'), html);
  assert.ok(!html.includes('<b>'), html);
  assert.ok(html.includes('<a href="https://example.com/one" target="_blank" rel="noopener noreferrer">1</a>'), html);
  assert.ok(!html.includes('cite-ref'), html);
});

check('链接查询串中的 & 只编码一次', () => {
  const html = renderMarkdown('[参数](https://example.com/?a=1&b=2)');
  assert.ok(html.includes('href="https://example.com/?a=1&amp;b=2"'), html);
  assert.ok(!html.includes('&amp;amp;'), html);
});

check('围栏代码块保留原文并转义，不转换 [1] 与 HTML', () => {
  const md = '```html\n<script>alert(1)</script>\n答案见 [1] 与 **不加粗**\n```';
  const html = renderMarkdown(md);
  assert.ok(html.includes('<pre><code class="language-html">'), html);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), html);
  assert.ok(html.includes('答案见 [1] 与 **不加粗**'), html);
  assert.ok(!/<script/i.test(html), html);
  assert.ok(!html.includes('cite-ref'), html);
  assert.ok(html.includes('class="md-copy"'), html);
  assert.ok(html.includes('>html</span>'), html);
});

check('未闭合的流式代码块也会被容错闭合', () => {
  const html = renderMarkdown('前文\n\n```js\nconst x = "[2]";\nif (a < b) {');
  assert.ok(html.includes('<div class="md-code">'), html);
  assert.ok(html.includes('const x = &quot;[2]&quot;;'), html);
  assert.ok(html.includes('if (a &lt; b) {'), html);
  assert.equal((html.match(/<div class="md-code">/g) || []).length, 1, html);
  assert.equal((html.match(/<\/div>/g) || []).length, 2, html);
  assert.ok(html.includes('</code></pre></div>'), html);
  assert.ok(!html.includes('cite-ref'), html);
});

check('危险语言名不会进入 class 属性', () => {
  const html = renderMarkdown('```"><img src=x onerror=alert(1)>\nconst a = 1;\n```');
  assert.ok(!/language-.*onerror/i.test(html), html);
  assert.ok(!/<img/i.test(html), html);
  assert.ok(html.includes('>CODE</span>'), html);
});

check('行内代码中的 [1] 与 * 不被转换', () => {
  const html = renderMarkdown('看 `答案[1] 与 **不加粗** <b>x</b>` 以及真正的 [2]');
  assert.ok(html.includes('<code>答案[1] 与 **不加粗** &lt;b&gt;x&lt;/b&gt;</code>'), html);
  assert.equal((html.match(/class="cite-ref"/g) || []).length, 1, html);
  assert.ok(html.includes('data-cite="2"'), html);
});

check('标题、分隔线、引用块、段落与换行', () => {
  const html = renderMarkdown('# 一级标题\n\n#### 四级标题\n\n第一行\n第二行\n\n> 引用段落 [1]\n> 第二行引用\n\n---');
  assert.ok(html.includes('<h1>一级标题</h1>'), html);
  assert.ok(html.includes('<h4>四级标题</h4>'), html);
  assert.ok(html.includes('<p>第一行<br>第二行</p>'), html);
  assert.ok(html.includes('<blockquote><p>引用段落 <button class="cite-ref" data-cite="1"'), html);
  assert.ok(html.includes('<hr>'), html);
});

check('无序、有序列表与一层嵌套', () => {
  const md = [
    '- 第一项 **重点**',
    '  - 子项 A',
    '  - 子项 B',
    '- 第二项 [1]',
    '',
    '1. 有序一',
    '2. 有序二'
  ].join('\n');
  const html = renderMarkdown(md);
  assert.ok(html.includes('<ul><li>第一项 <strong>重点</strong><ul><li>子项 A</li><li>子项 B</li></ul></li><li>第二项 <button class="cite-ref" data-cite="1"'), html);
  assert.ok(html.includes('<ol><li>有序一</li><li>有序二</li></ol>'), html);
  assert.equal((html.match(/<ul>/g) || []).length, 2, html);
  assert.equal((html.match(/<\/ul>/g) || []).length, 2, html);
});

check('列表内不把 * 强调符误当列表项', () => {
  const html = renderMarkdown('- 项目 *斜体* 与 **粗体**\n- 下一项');
  assert.ok(html.includes('<li>项目 <em>斜体</em> 与 <strong>粗体</strong></li>'), html);
  assert.equal((html.match(/<li>/g) || []).length, 2, html);
});

check('粗体、斜体与嵌套强调', () => {
  const html = renderMarkdown('**粗体**、*斜体*、**粗体里的 *斜体***、snake_case_name 不被误伤');
  assert.ok(html.includes('<strong>粗体</strong>'), html);
  assert.ok(html.includes('<em>斜体</em>'), html);
  assert.ok(html.includes('<strong>粗体里的 <em>斜体</em></strong>'), html);
  assert.ok(html.includes('snake_case_name'), html);
});

check('安全表格渲染并对单元格转义', () => {
  const md = '| 名称 | 说明 |\n| --- | :---: |\n| RAG | **检索** [1] |\n| <img onerror=1> | 第二行 |';
  const html = renderMarkdown(md);
  assert.ok(html.includes('<div class="md-table-wrap"><table><thead><tr><th>名称</th>'), html);
  assert.ok(html.includes('<strong>检索</strong> <button class="cite-ref" data-cite="1"'), html);
  assert.ok(html.includes('&lt;img onerror=1&gt;'), html);
  assert.ok(!/<img/i.test(html), html);
  assert.ok(html.includes('text-align:center'), html);
});

check('NUL 占位符注入不会破坏 token 还原或产生 XSS', () => {
  const html = renderMarkdown('正文\u0000ZY0\u0000 `code` \u0000ZY999\u0000 <img src=x onerror=1>');
  assert.ok(!html.includes('\u0000'), html);
  assert.ok(html.includes('<code>code</code>'), html);
  assert.ok(!/<img/i.test(html), html);
});

check('不支持的图片语法按字面显示，不加载外部资源', () => {
  const html = renderMarkdown('![描述](https://example.com/a.png)');
  assert.ok(!/<img/i.test(html), html);
  assert.ok(html.includes('![描述](https://example.com/a.png)'), html);
});

check('段落中出现未闭合标记时不抛异常并保持标签平衡', () => {
  const samples = ['**未闭合', '*未闭合', '[链接](https://x.com', '`未闭合', '> 引用\n> - 列表 [2]', '- 列表\n  - 嵌套\n- 返回', '***三重强调***'];
  for (const sample of samples) {
    const html = renderMarkdown(sample);
    assert.equal(typeof html, 'string');
    assert.ok(!/<script/i.test(html));
    const opens = (html.match(/<(strong|em|ul|ol|li|blockquote|p|code)\b/g) || []).length;
    const closes = (html.match(/<\/(strong|em|ul|ol|li|blockquote|p|code)>/g) || []).length;
    assert.equal(closes, opens, '标签不平衡: ' + sample + ' => ' + html);
  }
});

console.log('\n' + passed + ' checks passed.');
