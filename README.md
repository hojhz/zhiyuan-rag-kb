# 知渊 ZHIYUAN · RAG 知识库

> 让每一份文档，都成为可追溯的答案。

本地优先、引用可溯源的中文知识库问答系统：导入文档 → 解析 → 切块 → 建索引 → 检索 → 回答并标注出处。纯 Python 标准库后端 + 零依赖原生前端，无需 `pip install`、无需 Node 构建、无需外网即可运行。

- **当前状态**：已在本机启动 → <http://127.0.0.1:18760>（默认知识库已内置 3 篇示例文档 / 24 个片段，本地抽取式模式下即可直接提问）。
- **未配置大模型时**：完全本地运行，用「本地抽取式回答」从命中片段中摘录关键句并标注 `[n]`。
- **配置 OpenAI 兼容大模型后**：流式（SSE）生成归纳式回答，仍要求只依据检索片段并标注引用。
- **开源仓库**：<https://github.com/hojhz/zhiyuan-rag-kb>
- **安装包**：[Releases](https://github.com/hojhz/zhiyuan-rag-kb/releases/latest) 提供 `luci-app-ragkb_1.0.1-1_all.ipk` 与 `luci-app-ragkb.tar.gz`；本地重新打包用 `python scripts/build-ipk.py`（输出 `dist/luci-app-ragkb_1.0.1-1_all.ipk`）。

---

## 一、功能一览

| 模块 | 能力 |
|---|---|
| 多知识库 | 新建 / 重命名 / 删除 / 切换；统计文档数与片段数；删除最后一个库时自动回落默认库；支持重建索引 |
| 文档导入 | 上传文件（可多选、拖拽）或粘贴文本；支持 `.md .markdown .txt .rst .log .csv .json .html .htm .docx .pdf`；单文件 ≤ 20 MB |
| 文档管理 | 侧栏文档列表、全文预览、切块预览（小节路径 / 片段序号 / 字符范围）、删除（含其片段与索引） |
| 检索问答 | 中文二元组 + 英文/数字分词；FTS5 BM25 + IDF 覆盖度 + 标题/短语重排；Top K、分块大小、重叠、相关度阈值可调 |
| 回答与引用 | 抽取式 / LLM 流式两种模式；回答中 `[n]` 可点击；引用卡片展示文档、小节、摘要、相关度；引用抽屉查看原文片段并跳转文档全文 |
| 对话体验 | Enter 发送 / Shift+Enter 换行、停止生成、重新生成、复制回答、按知识库保留本次会话消息、移动端抽屉布局 |
| 设置 | 模型服务（Base URL / API Key / 模型 / 温度 / 测试连接）、检索参数；API Key 仅存本机且接口始终脱敏 |
| 安全 | 默认只监听 `127.0.0.1`；Markdown 渲染先转义再解析（防 XSS，链接仅 http/https/mailto）；静态文件防路径穿越 |

界面：品牌「渊」印章、暖纸色 + 墨松绿 + 朱砂点缀、衬线标题、纸张噪点微光、全线性 SVG 图标、桌面三栏与 ≤980px 移动端适配。

## 二、启动与停止

环境：Windows + Python 3.12 及以上（实测 3.12.14 与 3.15.2），**只用标准库**。

```bat
:: 双击或在终端执行（优先使用工作区 _shared\bin\py.bat 的共享 Python 运行时）
projects\rag-kb\start.bat

:: 常用参数（原样传给 app\server.py）
projects\rag-kb\start.bat --port 18761 --host 127.0.0.1
projects\rag-kb\start.bat --data-dir D:\my-rag-data
projects\rag-kb\start.bat --no-seed          :: 不写入示例种子文档
```

然后浏览器打开 <http://127.0.0.1:18760>。停止服务：

```bat
projects\rag-kb\stop.bat            :: 默认停 18760
projects\rag-kb\stop.bat 18761      :: 停指定端口
```

也可以脱离启动脚本直接运行：`python app\server.py --port 18760`（任意工作目录均可）。

环境变量：`RAG_HOST`、`RAG_PORT`、`RAG_DATA_DIR`、`RAG_SEED=0`（关闭种子）、`RAG_LLM_BASE_URL`、`RAG_LLM_API_KEY`、`RAG_LLM_MODEL`；命令行参数优先于环境变量。

> 注意：同一数据目录请只运行一个服务实例。Windows 下重复启动可能都绑定成功，导致请求打到旧代码实例。

## 三、配置大模型（可选）

打开页面左下角「设置 → 模型服务」，填写任意 **OpenAI 兼容** 接口：

| 字段 | 示例 |
|---|---|
| API Base URL | `https://api.deepseek.com/v1`、`https://api.openai.com/v1`、本机 Ollama `http://127.0.0.1:11434/v1` |
| API Key | 你的密钥（Ollama 等无鉴权服务可随意填一个非空占位） |
| 模型名称 | `deepseek-chat`、`gpt-4o-mini`、`qwen2.5:7b` 等 |
| 温度 | 默认 `0.2`，知识库问答建议 0–0.3 |

点击「测试连接」会先请求 `{base_url}/models`，失败或 404 时回退为一次极小的 chat 请求；保存后侧栏模式徽标会变为模型名。

- 生效配置优先级：内置默认值 < 环境变量 `RAG_LLM_*` < `data/settings.json`（页面保存的配置）。
- 密钥只保存在 `data/settings.json`（建议不要提交或分享该文件）；`GET /api/settings` 只返回 `api_key_set` 与脱敏的 `api_key_masked`。页面保存时留空密钥输入框表示保持不变，只有点击「清除密钥」才会清空。
- 配置大模型后，问题、最近对话历史与检索片段会被发送到该模型服务；未配置时不产生任何外部请求。

## 四、RAG 实现说明

1. **解析**（`app/parsers.py`）：纯文本编码探测（utf-8 / utf-16 / gb18030 / latin-1）；HTML 去噪并保留标题层级；DOCX 解析段落、表格与标题样式；PDF 用标准库解压内容流、解析 `Tj/TJ/'/"` 文本操作符并用字体的 `ToUnicode` CMap 还原文字。
2. **切块**（`app/chunker.py`）：按 Markdown 标题维护小节路径（如 `白皮书 > 3. 切块策略`），小节内按段落/句子边界聚合，代码块与表格尽量保持完整；相邻块保留受控重叠。默认 `chunk_size=600` 字符、`chunk_overlap=80` 字符。
3. **索引**（`app/db.py` + `app/retriever.py`）：SQLite WAL；`chunks` 表存内容与元数据，`chunks_fts`（FTS5 `unicode61`）存分词令牌：中文按字符二元组（bigram）、英文/数字按小写词；删除文档/知识库时同步清理片段、FTS 行与上传原文件。
4. **检索**：查询分词并过滤问句停用二元组；FTS5 `MATCH ... OR ...` 取候选，再综合 BM25 归一化、IDF 加权词项覆盖率、标题/小节命中加分、查询短语子串加分重排为 `[0,1]` 的 `score`；低于 `min_score`（默认 `0.12`）的片段不进入回答。**这是本地词法（关键词）混合重排，不含向量嵌入/语义检索**，无第三方向量模型依赖。
5. **回答**（`app/rag.py`）：命中片段编号 `[1..k]` 作为 `citations`。
   - 未配置 LLM：按名次加权 + 词项覆盖度挑句（英文词项要求完整单词命中），摘录成列表并为每句标注所属片段编号；没有足够相关内容时明确返回「未找到」且 `citations` 为空。
   - 配置 LLM：系统提示要求「只依据参考资料、句子末标注 `[n]`、资料不足就直说、不编造」；以 SSE 推送 `meta → delta… → done`（中途出错只发 `error` 后结束）。
6. **参数**：`top_k` 1–10（默认 5）、`chunk_size` 200–2000、`chunk_overlap` 0–500 且小于分块大小、`min_score` 0–1（默认 0.12）。分块参数只对新导入文档生效，已有文档需执行「重建索引」。

## 五、目录结构

```
projects/rag-kb/
├─ start.bat / stop.bat       启动与停止脚本
├─ samples/                   3 篇内置示例文档（使用指南、RAG 白皮书、虚构企业落地笔记）
├─ app/                       后端（纯标准库）
│  ├─ server.py               HTTP 服务入口、路由、SSE、静态托管、CLI/环境变量
│  ├─ config.py               路径与配置（默认 < 环境变量 < settings.json）、密钥脱敏
│  ├─ db.py                   SQLite schema 与连接
│  ├─ parsers.py              各格式文本抽取（含纯标准库 PDF 解析）
│  ├─ chunker.py              结构感知切块
│  ├─ retriever.py            分词、FTS 索引、混合打分检索
│  ├─ llm.py                  OpenAI 兼容客户端（流式/非流式、测试连接）
│  └─ rag.py                  知识库/文档 CRUD、导入、检索、抽取式与 LLM 问答
├─ frontend/                  前端（零依赖原生 HTML/CSS/JS）
│  ├─ index.html / styles.css / app.js
│  ├─ markdown.js             UMD Markdown 渲染（先转义再解析，引用标记）
│  ├─ sse.js                  UMD SSE 增量解析
│  ├─ favicon.svg
│  └─ tests/                  前端测试、Mock 服务、静态视觉快照（不参与运行）
├─ tests/
│  ├─ test_backend.py         后端 13 组端到端/单元测试（含假 OpenAI 服务）
│  ├─ e2e_browser.js          真实无头 Edge 端到端验收脚本（24 项）
│  └─ _tmp/                   测试临时数据与产物（可删，见下）
└─ data/                      运行时数据（自动创建）
   ├─ kb.sqlite3              知识库、文档、片段、FTS 索引
   ├─ uploads/                上传的原始文件
   └─ settings.json           页面保存的设置（含密钥，出现于保存后）
```

## 六、HTTP API 摘要

同一端口同时托管 API 与前端静态文件；JSON 统一 UTF-8，错误形如 `{"error":{"code":"...","message":"..."}}`。

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 状态、版本、当前模式（`extractive` / `llm`）、模型名 |
| `GET/POST /api/kbs`、`PATCH/DELETE /api/kbs/{id}` | 知识库增删改查；删除返回可选 `fallback_kb_id` |
| `GET /api/kbs/{id}/documents` | 文档列表（降序，不含全文） |
| `POST /api/kbs/{id}/documents/upload` | `multipart/form-data`，字段 `file`（单个或多个）；返回 `{documents, errors}` |
| `POST /api/kbs/{id}/documents/text` | 粘贴文本 `{title, content}` |
| `GET /api/documents/{id}`、`GET .../chunks`、`DELETE /api/documents/{id}` | 文档全文、切块列表、删除 |
| `POST /api/kbs/{id}/reindex` | 按当前分块参数重建索引 |
| `POST /api/search` | `{kb_id, query, top_k?}` → 命中片段（含 `score` / `snippet` / `content`） |
| `POST /api/chat` | `{kb_id, question, top_k?, history?, stream?}`；`stream=true`（默认）返回 SSE：`meta`（含 `citations`）→ `delta` → `done` / 出错 `error`；`stream=false` 返回 JSON |
| `GET/PUT /api/settings` | 模型与检索配置；`api_key` 省略=不改、`""`=清除 |
| `POST /api/settings/test` | 测试模型连接，始终 HTTP 200 + `{ok, message, latency_ms, models?}` |

## 七、验证记录

| 验证 | 命令（在工作区根目录执行） | 结果 |
|---|---|---|
| 后端 | `python projects\rag-kb\tests\test_backend.py` | **13 / 13 通过**：种子与 CRUD、粘贴/MD/DOCX/HTML/PDF 解析、中英检索、无关问题空结果、删除与 FTS 清理、抽取式与假 LLM 流式/错误、设置掩码与持久化、错误码/413/415/静态路径穿越 |
| 前端单元 | `_shared\bin\node.bat projects\rag-kb\frontend\tests\markdown.test.js` 等（见 `frontend/tests/README.md`） | Markdown 22 项、SSE 11 项、静态检查 21 项、Mock API 15 项、业务冒烟 28 步全部通过（子智能体执行） |
| 真实浏览器 E2E | 先启动服务，再 `_shared\bin\node.bat projects\rag-kb\tests\e2e_browser.js`（无头 Edge + CDP，仅用 Node 24 内置模块） | **24 / 24 通过**：欢迎态、真实提问与 SSE 流式回答、引用抽屉、全文/切块预览、设置、上传真实文件→提问命中→引用核对→界面删除、新建空库→无答案提示→删除回落默认库、移动端布局、控制台零错误 |
| 启动脚本 | `start.bat --port 18770 --data-dir <临时目录>` + `stop.bat 18770` | 共享运行时 Python 3.12.14 下正常启动、种子 3 篇 24 片段、正常停止 |

`e2e_browser.js` 会在默认库上传一篇临时文档后删除，并创建/删除一个临时知识库；运行后默认库仍为 3 篇种子文档。

## 八、已知限制

- **PDF**：纯标准库尽力提取，不支持 OCR（扫描件）、加密 PDF、XObject Form 内文本与 Type3/自定义编码字体；提取不到有效文字时会给出可读中文错误（转为 TXT 或先 OCR 再导入）。其他格式为常用文档的标准解析。
- **检索**：关键词/BM25 路线，不是向量语义检索；同义改写能力强的问题可能召回不到，换一个更贴近原文的问法或调低阈值通常可解。
- **抽取式回答**：只是相关句子摘录，不是通顺的归纳；未配置大模型时这是预期行为。
- **单机单用户**：没有账号、权限与多租户隔离；服务只应绑定 `127.0.0.1`，不要直接暴露到公网或不可信网络。
- **会话**：聊天消息仅保留在浏览器内存中（按知识库分开，刷新后清空）；知识库、文档与索引持久化在 `data/`。
- **同步处理**：上传解析、重建索引在请求内同步完成，大文档/大库会耗时较长；单文件 20 MB、JSON 请求体 5 MB、上传请求 60 MB 上限。
- **前端**：原生中文输入法组合输入、真实剪贴板、触屏拖拽、屏幕阅读器未做真实浏览器自动化（逻辑由 DOM 垫片测试覆盖）。

## 九、备份与迁移

停止服务后复制整个 `data/` 目录即可（含知识库、切块、原文与设置）。迁移到别的机器时注意 `settings.json` 里的 API Key；换端口用 `--port` 或 `RAG_PORT`。修改大模型/检索参数后立即生效；修改分块参数后需对已有知识库执行「重建索引」。

## 十、OpenWrt / LuCI 插件

部署到 OpenWrt 路由器后，可在 LuCI 后台「服务 → 知渊知识库」里启停服务、改端口/路径/Python、管理模型与检索设置、看日志、打开问答控制台：

- 插件目录：[openwrt/luci-app-ragkb](openwrt/luci-app-ragkb/README.md)，内含 `install.sh` / `uninstall.sh`、UCI 配置、procd 服务脚本、rpcd 后端（`status`/启停为纯 Shell，配置写入与设置代理用 Python 标准库）、LuCI JS 页面与内嵌样式，可选 `Makefile` 打 ipk。状态每 12 秒轮询且仅页面可见时刷新；页面采用 OpenList 风格的宽松表单与「打开 Web 界面」直达按钮。
- 快速安装（PC 上执行，路由器 IP 按实际替换）：

  ```powershell
  cd projects\rag-kb\openwrt
  scp -r luci-app-ragkb root@192.168.1.1:/tmp/
  ssh root@192.168.1.1 "sh /tmp/luci-app-ragkb/install.sh"
  ```

  然后强制刷新 LuCI，进入「服务 → 知渊知识库」，确认路径与端口后点击「保存并应用」。

- 也可以直接安装 ipk：`dist/luci-app-ragkb_1.0.1-1_all.ipk`（`opkg install /tmp/luci-app-ragkb_1.0.1-1_all.ipk`，详见 [插件 README](openwrt/luci-app-ragkb/README.md)）；重新打包用 `python scripts/build-ipk.py`。

## 十一、中间产物与清理

- `data/`：正式运行数据，**必留**（删了知识库就没了）。
- `tests/_tmp/`：测试运行产生的临时数据（历次临时库、浏览器配置、性能基准库、验收截图等）；**可删**，测试可重新生成，已被 `.gitignore` 忽略。仓库中仅保留少量验收证据（`e2e_shots/`、`e2e_report.json`、`luci_preview_dark.png` 等）供参考，可留可删。
- `app/__pycache__/`、`tests/__pycache__/`、`scripts/__pycache__/`：Python 字节码缓存；**可删**（自动重建）。
- `dist/`、`openwrt/luci-app-ragkb.tar.gz`：打包产物，**可重新生成**（`python scripts/build-ipk.py`）；GitHub Release 附件即来自它们，本地已被 `.gitignore` 忽略。
- `frontend/tests/visual/`（约 2.4 MB，静态验收快照）：**可留或可删**，不参与运行，已被 `.gitignore` 忽略。
