# luci-app-ragkb · 知渊知识库 LuCI 插件

在 OpenWrt 后台（LuCI）里管理「知渊 RAG 知识库」服务：**服务 → 知渊知识库**。

- 顶部状态行（OpenList 风格）：`● 知渊运行中` + 绿色主按钮 **打开 Web 界面 ↗**（新标签页直达知渊问答前台）；其后是重启 / 停止，停止状态下只显示启动；下方一行小字展示 PID、运行时长、端口、自启、问答模式、知识库 / 文档 / 片段统计与数据占用
- 服务控制：启动 / 停止 / 重启（走 procd）；状态每 **12 秒**轮询一次，**仅当浏览器标签页可见时才刷新**，切回标签页立即刷新一次。状态查询与启停按钮由**纯 Shell** 实现，轮询不会额外拉起 Python 进程
- 基本设置（写入 `/etc/config/ragkb`）：监听地址、端口、Python 解释器、项目目录、数据目录、日志文件、挂载等待秒数、开机自启、首次启动是否导入示例文档；**保存并应用**会自动写 UCI、设置自启并重启服务
- 模型与检索设置：与知渊网页「设置」**同一份配置**（`data/settings.json`），通过本机 `/api/settings` 读写；支持测试连接、API Key 脱敏与清除、Top K / 分块大小 / 重叠 / 相关度阈值
- 服务日志：查看最近 100 / 200 / 500 行、刷新、清空

零构建：纯 LuCI JS 视图 + UCI + procd + rpcd（状态/启停用 POSIX Shell，配置写入与设置代理用 Python 标准库），不依赖浏览器外网资源。页面为宽松的「左标签右输入、说明在下方」经典表单布局；**全部样式内嵌在 main.js 中**，不依赖额外的 CSS 文件加载，深浅主题下都能正常显示。

---

## 1. 前置条件

1. 路由器已按 [项目 README](../../README.md) 安装好 Python 3 与后端：至少已把 `app/`、`frontend/`、`samples/` 放到路由器上（默认 `/mnt/sda1/rag-kb`）。还没放的话先在 PC 上执行：

   ```powershell
   cd C:\Users\hojhz\Documents\deepseek-harness\default-workspace\projects\rag-kb
   ssh root@192.168.1.1 "mkdir -p /mnt/sda1/rag-kb"
   scp -r app frontend samples root@192.168.1.1:/mnt/sda1/rag-kb/
   ```

2. 路由器已有：`python3`（含 `sqlite3`、`ssl`、`urllib`、`xml`）、`ca-bundle`（调用大模型 HTTPS 时需要）、`uci`、`rpcd`、`uhttpd`（或其它 LuCI 前端）。
3. OpenWrt 21.02 / 22.03 / 23.05 / 24.10（LuCI JS 界面）。更早的 Lua CBI 界面不适用。

> 如果路由器上之前按手动教程创建过 `/etc/init.d/ragkb` 并正在运行：安装脚本会先 `stop` 旧服务再覆盖为 UCI 版；若你曾**手动**执行 `python3 app/server.py` 启动过服务，请先结束那个进程，否则端口会被占用。

## 2. 安装（推荐：复制文件 + install.sh，不需要 OpenWrt SDK）

在 PC 上把整个插件目录传到路由器 `/tmp`（`tests/` 可以不传）：

```powershell
cd C:\Users\hojhz\Documents\deepseek-harness\default-workspace\projects\rag-kb\openwrt
scp -r luci-app-ragkb root@192.168.1.1:/tmp/
ssh root@192.168.1.1 "sh /tmp/luci-app-ragkb/install.sh"
```

在路由器上可选参数：`sh /tmp/luci-app-ragkb/install.sh --start` 安装后立即启动服务。

也可以直接分发已打好的压缩包 `openwrt/luci-app-ragkb.tar.gz`（32 KB，解压后就是上面那个目录）：

```powershell
cd C:\Users\hojhz\Documents\deepseek-harness\default-workspace\projects\rag-kb\openwrt
scp luci-app-ragkb.tar.gz root@192.168.1.1:/tmp/
ssh root@192.168.1.1 "tar -xzf /tmp/luci-app-ragkb.tar.gz -C /tmp && sh /tmp/luci-app-ragkb/install.sh"
```

脚本会做的事情：

- 保留已有 `/etc/config/ragkb`（首次安装写入默认配置）
- 复制服务脚本、rpcd 后端、菜单 / ACL、LuCI 页面与样式
- 把脚本行尾统一为 LF、补可执行权限
- 执行 `/etc/init.d/ragkb enable`（开机自启，默认**不立即启动**）
- 重载 `rpcd` 与 `uhttpd`，清掉 `/tmp/luci-*cache`
- **不会**改动项目代码与数据目录

安装完在浏览器里强制刷新 LuCI（Ctrl+F5），左侧「服务」菜单下出现 **知渊知识库**。

### 首次进入页面

1. 点开 **服务 → 知渊知识库**。
2. 在「基本设置」里确认/修改：
   - 项目目录：默认 `/mnt/sda1/rag-kb`
   - 数据目录：默认 `/mnt/sda1/rag-kb-data`
   - Python：默认 `/usr/bin/python3`（Entware 可填 `/opt/bin/python3`）
   - 端口：默认 `18760`，监听地址默认 `0.0.0.0`
   - 开机自启 / 首次启动导入示例文档
3. 点击 **保存并应用**：后端会校验路径、写 UCI、设置自启并重启服务；1～2 秒后状态卡变为「运行中」，出现「打开知渊控制台 ↗」链接。
4. 之后所有设置（模型 / 检索参数 / 日志）都在这个页面管理，不用再 SSH。

## 3. 页面说明

| 区块 | 内容 |
|---|---|
| 顶部状态行 | 状态文字（知渊运行中 / 知渊启动中… / 知渊已停止 / 无法读取状态）、**打开 Web 界面 ↗**（绿色主按钮，新标签页跳转到 `http://<当前主机>:<端口>/`）、重启、停止；停止时只显示启动。下方元信息：PID、已运行、端口、开机自启、版本与问答模式、知识库 / 文档 / 片段、数据占用 |
| 基本设置 | 服务级 UCI 参数。`保存并应用` = 校验 → 写 `/etc/config/ragkb` → `uci commit` → enable/disable → 重启服务 → 刷新页面状态、模型设置与日志 |
| 模型与检索设置 | 服务未运行时自动禁用并给出提示，启动后自动读取；字段与网页「设置」完全一致。保存后立即生效。修改分块参数后已有文档需到网页「重建索引」 |
| 服务日志 | 读 `log_file`（默认 `/var/log/ragkb.log`），可选 100/200/500 行、刷新、清空 |

状态刷新策略：`POLL_INTERVAL = 12`（秒，位于 `main.js` 顶部）。`poll` 回调在 `document.visibilityState === 'hidden'` 时直接返回、不发起任何 RPC；监听 `visibilitychange`，标签页重新可见时立刻刷新一次。这样后台标签页不会定时唤醒 rpcd。

关于 API Key 的规则（与网页一致）：

- 后端 `data/settings.json` 中的密钥只以 `sk-***abcd` 脱敏形式返回，页面永远不回显明文
- 输入框留空保存 = 保持已保存密钥不变
- 输入新值保存 = 覆盖为新密钥
- 点击「清除已保存密钥」再保存 = `api_key: ""`，清除密钥

## 4. UCI 配置 `/etc/config/ragkb`

```
config ragkb 'main'
	option host '0.0.0.0'          # 监听地址；0.0.0.0 允许局域网访问
	option port '18760'            # 端口
	option app_dir '/mnt/sda1/rag-kb'        # 项目目录（含 app/ frontend/ samples/）
	option data_dir '/mnt/sda1/rag-kb-data'  # 数据目录（建议 ext4 的 USB 分区）
	option python '/usr/bin/python3'         # Python 解释器绝对路径
	option seed '1'                # 1=数据目录为空时导入 samples；0=--no-seed
	option wait_mount '20'         # 开机等待 app/server.py 出现的最长秒数
	option log_file '/var/log/ragkb.log'     # 服务 stdout/stderr 日志（默认 tmpfs）
```

修改方式：LuCI 页面，或 SSH 下 `uci set ragkb.main.port=18760 && uci commit ragkb && /etc/init.d/ragkb restart`。

## 5. 工作原理

```
浏览器 (LuCI 页面)
   │  每 12 秒轮询状态（仅标签页可见时）；点击时启停 / 保存设置 / 看日志
   ▼
rpcd  ubus 对象 "ragkb"   ← /usr/share/rpcd/acl.d/luci-app-ragkb.json 控制权限
   │  /usr/libexec/rpcd/ragkb (POSIX Shell 后端)
   ├─ list / status / start / stop / restart / enable / disable
   │      纯 Shell，不启动 Python：
   │      status 读取 /proc（PID、运行时长）、UCI、du、wget 请求本机 /api/health 与 /api/kbs
   │      启停调用 /etc/init.d/ragkb（procd）
   └─ save_config / logs / clear_logs / get_settings / put_settings / test_connection
          → /usr/libexec/ragkb-ctl.py（Python 标准库，仅在点击操作/加载设置时运行，不在轮询路径上）
              ├─ save_config：校验 + uci CLI 写配置 + enable/disable + 重启服务
              └─ 其余：本机 HTTP API 代理或日志 JSON 读取
```

- 前端只调用 ubus 的 `ragkb` 对象，不使用 `fs.exec`，也不需要把 UCI 权限暴露给浏览器；ACL 里 `read`/`write` 分离。
- 轮询成本：每次 `status` 只有 Shell 内建命令、8 次很小的 `uci get`、`/proc` 遍历（仅对 comm 为 `python*` 的进程读取 cmdline，需要 `tr`）、`du -sk`、最多两次本机 `wget`，**不会再为每次轮询启动 Python 解释器**（此前约每 5 秒就多一个约 15–25 MB 的 Python 进程）。页面不可见时零请求。
- 服务由 `/etc/init.d/ragkb`（procd）托管：`config_load ragkb` 读取 UCI，启动前自动清理同项目路径的残留 `server.py` 实例（防止手动启动的旧实例占用端口导致 procd 反复重启），然后 `exec python3 … >> $_log 2>&1`，procd 跟踪的仍是 Python 主进程；`service_triggers` 支持 `reload`。
- 模型与检索参数直接读写后端 `/api/settings`，与知渊网页「设置」同一份 `data/settings.json`，不存在两套配置漂移。
- 「打开知渊控制台」使用当前访问 LuCI 的主机名 + UCI 端口拼出 `http://<主机>:<端口>/`。

安装后的文件清单：

| 路径 | 作用 |
|---|---|
| `/etc/config/ragkb` | UCI 配置（升级保留） |
| `/etc/init.d/ragkb` | procd 服务脚本 |
| `/usr/libexec/rpcd/ragkb` | rpcd 后端（可执行）：`list` / `status` / 启停为纯 Shell，其余转交 Python |
| `/usr/libexec/ragkb-ctl.py` | rpcd 的 Python 辅助实现：配置写入、模型设置读写/测试、日志 JSON（不在状态轮询路径上） |
| `/usr/share/luci/menu.d/luci-app-ragkb.json` | 菜单：服务 → 知渊知识库 |
| `/usr/share/rpcd/acl.d/luci-app-ragkb.json` | ACL 权限 |
| `/www/luci-static/resources/view/ragkb/main.js` | LuCI 页面 |
| ~~`main.css`~~ | 旧版单独样式文件已取消：样式内嵌在 `main.js`，升级安装时脚本会自动删除旧的 `main.css` |

## 6. 升级 / 卸载

```sh
# 升级：重新 scp 到 /tmp 后再次安装即可（/etc/config/ragkb 与数据目录保留）
sh /tmp/luci-app-ragkb/install.sh

# 卸载：停止并禁用服务，删除插件文件；保留 /etc/config/ragkb 与数据目录
sh /tmp/luci-app-ragkb/uninstall.sh
# 确认不再需要时手动清理：
# rm -rf /etc/config/ragkb /mnt/sda1/rag-kb /mnt/sda1/rag-kb-data
```

## 7. 安装包（ipk）与自行构建

仓库提供可直接安装的包：

- `dist/luci-app-ragkb_1.0.2-1_all.ipk`：标准 opkg 安装包（架构 `all`，依赖 `libc, python3, ca-bundle`）
- `openwrt/luci-app-ragkb.tar.gz`：手动 `install.sh` 包

在路由器上安装 / 升级 ipk：

```sh
scp dist/luci-app-ragkb_1.0.2-1_all.ipk root@192.168.1.1:/tmp/
ssh root@192.168.1.1 "opkg install /tmp/luci-app-ragkb_1.0.2-1_all.ipk"
```

`postinst` 会补齐脚本可执行权限、清理旧 `main.css`、启用开机自启、在知渊后端已部署时重启服务、重载 rpcd/uhttpd 并清理 LuCI 缓存；`prerm` 在升级或卸载前停止服务。安装后强制刷新 LuCI（Ctrl+F5），进入「服务 → 知渊知识库」。

没有 OpenWrt SDK 也可以重新打包（纯 Python 标准库脚本：生成含 0755/0644 权限的 `data.tar.gz`、`control`、`conffiles`、`postinst`、`prerm`、`debian-binary`，并自检归档结构）：

```sh
python scripts/build-ipk.py
```

（在 `projects/rag-kb` 仓库根目录执行；同时刷新 `openwrt/luci-app-ragkb.tar.gz`。）

也可以用 `luci-app-ragkb/Makefile`（`luci.mk` 定义，`LUCI_DEPENDS:=+python3 +ca-bundle`）在 Linux 上用 OpenWrt SDK 构建：

```sh
cp -r luci-app-ragkb <sdk>/package/
cd <sdk> && make package/luci-app-ragkb/compile V=s
```

`Makefile` 路线未在本环境实测；单台路由器直接用上面的 ipk 或 `install.sh` 即可。ipk 安装流程同样尚未在真实 OpenWrt 路由器上实测（本环境无路由器）。

## 8. 排查

| 现象 | 处理 |
|---|---|
| 服务菜单里没有「知渊知识库」 | Ctrl+F5；`/etc/init.d/rpcd reload; /etc/init.d/uhttpd reload; rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache`；确认 `/usr/share/luci/menu.d/luci-app-ragkb.json` 与 view 文件存在；浏览器 F12 看是否有 JS 报错；确认是 LuCI JS（21.02+） |
| 页面提示「无法读取状态」 | SSH 执行 `/usr/libexec/rpcd/ragkb list` 与 `echo '{}' \| /usr/libexec/rpcd/ragkb call status`；确认 `/usr/libexec/rpcd/ragkb` 有可执行权限（`chmod 755`）；`ubus -v list ragkb`、`logread \| tail` 查看 rpcd 报错 |
| 保存设置报「找不到 uci 命令」/「Python 解释器不存在」 | 确认安装了 `python3`，或在页面把 Python 路径改为实际可执行文件（如 `/opt/bin/python3`） |
| 提示找不到 `…/app/server.py` | 项目目录填错或 USB 未挂载；先在 SSH 里 `ls /mnt/sda1/rag-kb/app/server.py` |
| 启动失败 / 一直「启动中」 | 看页面「服务日志」或 `cat /var/log/ragkb.log`；在 SSH 直接前台运行 `python3 /mnt/sda1/rag-kb/app/server.py --host 0.0.0.0 --port 18760 --data-dir /mnt/sda1/rag-kb-data` 看报错（很可能是 FTS5 未编入 SQLite、缺 `python3-urllib` 等） |
| 日志反复出现 `启动失败：无法监听 0.0.0.0:18760：[Errno 98] Address already in use`，页面显示运行十几秒又「停止/重启」 | 还有一个**不受 procd 管理的旧实例**占着 18760（多数是之前按手动教程在 SSH 前台跑过 `python3 app/server.py` 没关，或旧 init 脚本遗留）。页面状态按进程路径判断，所以旧实例还在应答健康检查时会显示「运行中」，而 procd 拉起的新实例绑定失败、每 5 秒重试一次。处理：`/etc/init.d/ragkb stop`（先停重试）→ `ps w \| grep 'app/server.py' \| grep -v grep` 找到旧 PID → `kill <旧PID>`（不退再 `kill -9`）→ `/etc/init.d/ragkb start`。新版 init 脚本的 `cleanup_stale_instances` 会在每次启动前自动清理「同项目路径 `app/server.py`」的残留实例，升级插件后点一次「重启」或「保存并应用」也能自愈 |
| 服务能起，但局域网打不开知渊 | 基本设置里监听地址需为 `0.0.0.0`（或具体 LAN IP），并确认防火墙未拦截 18760 |
| 保存配置后仍旧行为 | 确认没有另一个手动启动的 `server.py` 占着旧端口：`ps \| grep server.py`；一个数据目录只应跑一个实例 |
| 修改模型/检索参数没生效 | 设置保存立即生效；分块大小/重叠只对新导入文档生效，已有文档需在知渊网页知识库菜单里「重建索引」 |
| 路由器重启后日志没了 | 正常：`/var/log/ragkb.log` 在 tmpfs；需要保留可把日志文件改到 USB 路径（注意写入量） |

## 9. 本仓库内做过的验证与未验证项

已做：

- `tests/test-view.js`：在 Node vm 中用 LuCI/rpc/DOM 垫片加载真实 `main.js`，**45 项断言通过**——内嵌样式存在且限定作用域、OpenList 式标题栏 / 状态行 / 左右分栏表单、`打开 Web 界面` 链接随端口更新、UCI 回显、密钥脱敏/保留/覆盖/清除语义、测试连接、前端校验、保存并应用参数顺序、停止/启动时的按钮显隐与横幅、日志行数切换、**轮询间隔 12 秒、页面隐藏时不发 status 请求、重新可见时立即刷新一次**、rpcd 失败与恢复。
- `tests/test-rpcd-shell.sh`（POSIX sh + Python 仅用于夹具与 JSON 校验）：**8 项通过**——运行中状态（PID / 运行时长 / 配置 / health / kbs / 数据占用）汇总、**用 trap-python 验证 status 不调用配置的 Python 解释器**、已停止时不发 HTTP、HTTP 失败时降级为 null、自定义 UCI 配置与自启关闭回显、`list` 方法表、未知方法、缺服务脚本时 `start` 返回失败 JSON。
- 布局预览：用无头 Edge 渲染真实 `main.js` 的 DOM（1440 宽度、深色背景，见 `projects/rag-kb/tests/_tmp/luci_preview_dark.png`），核对后确认与目标样式一致：顶部绿色运行态 + 主按钮，表单宽松、标签右对齐、说明在输入框下方。
- `ragkb-ctl.py`：对运行中的真实后端（`http://127.0.0.1:18760`）实测 `list`、`status`、`get_settings`（读回真实设置）、`logs`、未知方法、非法 payload、`test_connection` 失败路径；`py_compile` 通过。
- 菜单 / ACL JSON 解析通过；`sh -n` 语法检查通过（init.d、rpcd 后端、install.sh、uninstall.sh）；全部文件 LF 行尾。

未验证（需要真实 OpenWrt 路由器）：

- 本环境没有可用的 OpenWrt 路由器，**未实际执行** rpcd 注册、LuCI 页面在真实浏览器中的渲染、procd 启停与 UCI 写入。上面这些在源码层面按 OpenWrt 21.02–24.10 的约定实现，Node 垫片测试不能替代真机验证。
- 真机首装后建议按顺序验证：① LuCI 出现菜单且页面可打开 → ② `保存并应用` 后状态变为运行中且 `wget -qO- http://127.0.0.1:18760/api/health` 正常 → ③ 点「打开知渊控制台」提问 → ④ 停止/启动按钮 → ⑤ 路由器重启后自启正常。

如果真机上某一步报错，把页面提示或 `logread | tail -n 50` 的输出发我即可快速定位。
