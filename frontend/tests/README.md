# 知渊前端 · 验证工具说明

本目录全部为**开发/验收用测试产物**，不参与产品运行；生产静态托管时可以整体排除 `tests/`。

## 1. 零依赖测试（不需要启动服务）

```powershell
_shared\bin\node.bat projects\rag-kb\frontend\tests\markdown.test.js
_shared\bin\node.bat projects\rag-kb\frontend\tests\sse.test.js
_shared\bin\node.bat projects\rag-kb\frontend\tests\static-checks.js
```

- `markdown.test.js`：Markdown 转义、XSS、引用标记、链接协议、代码块/表格/列表、未闭合围栏等 22 条断言。
- `sse.test.js`：SSE 逐字节分片、LF/CRLF/CR、多行 `data:`、BOM、回调异常等 11 条断言。
- `static-checks.js`：DOM id / ARIA 引用 / SVG 图标 / 外链 / API 路径 / 密钥保存语义 / CSS 括号平衡等 21 项检查。

## 2. Mock 服务与业务冒烟

```powershell
# 终端 A：启动测试替身（默认 18761，避免与真实后端 18760 冲突）
_shared\bin\node.bat projects\rag-kb\frontend\tests\mock-server.js 18761

# 终端 B：运行契约冒烟与业务冒烟
_shared\bin\node.bat projects\rag-kb\frontend\tests\api-smoke.js
_shared\bin\node.bat projects\rag-kb\frontend\tests\app-smoke.js
```

- `mock-server.js`：严格按 API 契约实现的内存 Mock（KB/Docs/Upload/Text/Reindex/Settings/SSE Chat）。`/__test/reset` 仅用于测试重置。
- `api-smoke.js`：15 步，验证 Mock 的 CRUD、上传/422、设置密钥语义、SSE 事件、中止与 fallback。
- `dom-shim.js` + `app-smoke.js`：在没有可用浏览器自动化的环境里，用极简 DOM 垫片在 Node 中运行**真实 `app.js` + 真实 HTTP Mock**。28 步覆盖首屏、问答流、停止/重新生成、引用抽屉、文档预览、粘贴/上传/删除、KB CRUD/切换/重建索引、设置密钥/校验/错误/清除、移动端侧栏、后端不可达重试等。
  - 局限：DOM 垫片不计算 CSS 布局，不是浏览器引擎；样式、真实滚动与焦点行为需在真实浏览器/设计工作台复核。

## 3. 视觉验收静态快照（供设计工作台）

```powershell
# 需要 Mock 服务已在 18761 运行
_shared\bin\node.bat projects\rag-kb\frontend\tests\make-visual-fixtures.js
```

生成的 `tests/visual/*.html` 是「真实 `app.js` 跑完特定交互后的 DOM」序列化成的无脚本静态页（内联当前 `styles.css`），用于 `preview_page` / `look_design` / `check_design`：

- 桌面：`welcome`、`conversation`、`citation-drawer`、`doc-preview-full`、`doc-preview-chunks`、`settings-llm`、`settings-retrieval`、`kb-popover`、`delete-kb`、`paste-modal`、`empty-kb`、`fatal-error`
- 移动 390px：`mobile-sidebar`、`mobile-conversation`、`mobile-citation-drawer`、`mobile-settings`、`mobile-doc-preview`

这些文件是**可再生测试快照**，不参与生产运行；修改样式后可重新生成再检查。

## 4. 真实后端联调与真实浏览器验收

- 主智能体已用 `projects/rag-kb/tests/test_backend.py`（13 组）验证真实后端，并用 `projects/rag-kb/tests/e2e_browser.js` 驱动无头 Edge 对 `http://127.0.0.1:18760` 做了真实端到端验收（24 项全过，截图与报告在 `projects/rag-kb/tests/_tmp/e2e_shots/` 与 `e2e_report.json`）：欢迎态、真实提问与 SSE 流式回答、引用抽屉、文档全文/切块预览、设置弹窗、上传真实文件后提问并命中引用、通过界面删除文档、新建空库无答案提示、删除知识库回落默认库、移动端布局与控制台零错误。
- 仍未经真实自动化覆盖的边缘输入：原生中文输入法组合输入、真实剪贴板、触屏拖拽、屏幕阅读器；这些逻辑由上面的 DOM 垫片测试覆盖，未在真实浏览器中逐项操作。
