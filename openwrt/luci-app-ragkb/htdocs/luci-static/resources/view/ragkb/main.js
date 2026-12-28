/*
 * luci-app-ragkb - LuCI view (JS, OpenWrt 21.02+ / 23.05 / 24.10)
 *
 * Layout follows the classic LuCI form style (like luci-app-openlist): a
 * title bar, a short description, a "运行中 + 打开 Web 界面" status line, then
 * roomy label-left / field-right form rows.
 *
 * All styles are embedded below and scoped under .ragkb-page so the page looks
 * the same in every LuCI theme and does not depend on extra CSS files loading.
 * All privileged work goes through the rpcd object "ragkb"
 * (/usr/libexec/rpcd/ragkb -> /usr/libexec/ragkb-ctl.py).
 */
'use strict';
'require view';
'require rpc';
'require ui';
'require poll';

var callStatus = rpc.declare({ object: 'ragkb', method: 'status' });
var callStart = rpc.declare({ object: 'ragkb', method: 'start' });
var callStop = rpc.declare({ object: 'ragkb', method: 'stop' });
var callRestart = rpc.declare({ object: 'ragkb', method: 'restart' });
var callSaveConfig = rpc.declare({
	object: 'ragkb',
	method: 'save_config',
	params: [ 'host', 'port', 'app_dir', 'data_dir', 'python', 'seed', 'wait_mount', 'log_file', 'enabled' ]
});
var callLogs = rpc.declare({ object: 'ragkb', method: 'logs', params: [ 'lines' ] });
var callClearLogs = rpc.declare({ object: 'ragkb', method: 'clear_logs' });
var callGetSettings = rpc.declare({ object: 'ragkb', method: 'get_settings' });
var callPutSettings = rpc.declare({ object: 'ragkb', method: 'put_settings', params: [ 'payload' ] });
var callTestConnection = rpc.declare({ object: 'ragkb', method: 'test_connection', params: [ 'payload' ] });

// Status polling interval in seconds while the browser tab is visible.
var POLL_INTERVAL = 12;

var PAGE_CSS = `
.ragkb-page {
	max-width: 980px;
	margin: 0 auto;
	padding: 4px 6px 40px;
	color: inherit;
	font-size: 14px;
	line-height: 1.6;
	font-family: inherit;
}
.ragkb-page *, .ragkb-page *::before, .ragkb-page *::after { box-sizing: border-box; }
.ragkb-page a { text-decoration: none; }

.ragkb-titlebar {
	margin: 0 0 14px;
	padding: 11px 18px;
	font-size: 21px;
	font-weight: 600;
	letter-spacing: .3px;
	line-height: 1.45;
	color: inherit;
	border: 1px solid rgba(127, 127, 127, .3);
	background: rgba(127, 127, 127, .1);
	border-radius: 3px;
}
.ragkb-desc {
	margin: 0 0 18px;
	font-size: 13.5px;
	line-height: 1.75;
	opacity: .86;
}

/* ---- top status line (like OpenList: state + "打开 Web 界面") ---------- */
.ragkb-statusblock { margin: 0 0 6px; }
.ragkb-statusline {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 10px 14px;
	min-height: 34px;
}
.ragkb-runstate {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	font-size: 15px;
	font-weight: 600;
	line-height: 34px;
	color: #8a8f88;
	white-space: nowrap;
}
.ragkb-runstate::before {
	content: "";
	width: 8px;
	height: 8px;
	border-radius: 50%;
	background: currentColor;
	flex: 0 0 auto;
}
.ragkb-runstate--running { color: #2eb67d; }
.ragkb-runstate--running::before { animation: ragkb-pulse 2.4s ease-in-out infinite; }
.ragkb-runstate--starting { color: #d9a441; }
.ragkb-runstate--stopped { color: #e0665a; }
.ragkb-runstate--error { color: #9a9a9a; }
@keyframes ragkb-pulse {
	0%, 100% { opacity: 1; }
	50% { opacity: .35; }
}
@media (prefers-reduced-motion: reduce) {
	.ragkb-runstate--running::before { animation: none; }
}
.ragkb-actions {
	display: inline-flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px;
}
.ragkb-meta {
	margin: 9px 0 0;
	font-size: 12.5px;
	line-height: 1.65;
	opacity: .72;
	word-break: break-word;
}
.ragkb-meta:empty { display: none; }
.ragkb-status-detail {
	margin: 3px 0 0;
	font-size: 13px;
	line-height: 1.65;
	opacity: .88;
}
.ragkb-divider {
	height: 1px;
	margin: 16px 0 4px;
	background: rgba(127, 127, 127, .24);
}

/* ---- buttons ----------------------------------------------------------- */
.ragkb-page .ragkb-btn {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	height: 34px;
	padding: 0 16px;
	margin: 0;
	font-size: 13.5px;
	font-weight: 500;
	font-family: inherit;
	line-height: 1;
	white-space: nowrap;
	color: inherit;
	background: rgba(127, 127, 127, .16);
	border: 1px solid rgba(127, 127, 127, .42);
	border-radius: 4px;
	cursor: pointer;
	text-decoration: none;
	box-shadow: none;
	text-shadow: none;
	transition: filter .15s ease, opacity .15s ease, background-color .15s ease;
}
.ragkb-page .ragkb-btn:hover { filter: brightness(1.1); color: inherit; text-decoration: none; }
.ragkb-page .ragkb-btn:active { filter: brightness(.96); }
.ragkb-page .ragkb-btn:disabled, .ragkb-page .ragkb-btn.is-disabled { opacity: .45; cursor: not-allowed; filter: none; }
.ragkb-page .ragkb-btn--primary {
	color: #fff;
	background: #2c7a5f;
	border-color: #2c7a5f;
	font-weight: 600;
}
.ragkb-page .ragkb-btn--primary:hover { background: #31896b; border-color: #31896b; color: #fff; }
.ragkb-page .ragkb-btn--sm {
	height: 30px;
	padding: 0 12px;
	font-size: 12.5px;
}
.ragkb-page .ragkb-btn-row {
	display: inline-flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px;
}
.ragkb-page .ragkb-linkbtn {
	margin: 5px 0 0;
	padding: 0;
	border: 0;
	background: none;
	box-shadow: none;
	color: #2fa07c;
	font-family: inherit;
	font-size: 12.5px;
	line-height: 1.5;
	cursor: pointer;
	text-decoration: underline;
	text-underline-offset: 3px;
}
.ragkb-page .ragkb-linkbtn:hover { opacity: .8; }
.ragkb-page .ragkb-linkbtn:disabled { opacity: .45; cursor: not-allowed; }

/* ---- sections ---------------------------------------------------------- */
.ragkb-section { margin: 30px 0 0; }
.ragkb-section:first-of-type { margin-top: 26px; }
.ragkb-section-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	flex-wrap: wrap;
	gap: 8px 12px;
	margin: 0 0 4px;
	padding-bottom: 9px;
	border-bottom: 1px solid rgba(127, 127, 127, .2);
}
.ragkb-section-title {
	margin: 0;
	padding: 0;
	font-size: 16px;
	font-weight: 600;
	letter-spacing: .3px;
	line-height: 1.4;
	color: inherit;
	border: 0;
	background: none;
}
.ragkb-section-sub { font-size: 12.5px; opacity: .62; line-height: 1.5; }
.ragkb-subhead {
	margin: 16px 0 0;
	padding: 0 0 0 246px;
	font-size: 12.5px;
	font-weight: 600;
	letter-spacing: .5px;
	opacity: .66;
	line-height: 1.5;
}

/* ---- rows: label right-aligned on the left, field on the right --------- */
.ragkb-row {
	display: flex;
	align-items: flex-start;
	margin: 0;
	padding: 13px 0 0;
}
.ragkb-row-label {
	flex: 0 0 246px;
	width: 246px;
	margin: 0;
	padding: 8px 18px 0 0;
	text-align: right;
	font-size: 13.5px;
	font-weight: 400;
	line-height: 1.55;
	color: inherit;
	opacity: .92;
}
.ragkb-field {
	flex: 1 1 auto;
	min-width: 0;
	max-width: 380px;
}
.ragkb-row-hint {
	margin: 6px 0 0;
	font-size: 12px;
	font-weight: 400;
	line-height: 1.65;
	opacity: .62;
}
.ragkb-row-hint:empty { display: none; }
.ragkb-page .ragkb-input {
	display: block;
	width: 100%;
	max-width: 100%;
	height: 38px;
	margin: 0;
	padding: 7px 11px;
	color: inherit;
	background: rgba(127, 127, 127, .1);
	border: 1px solid rgba(127, 127, 127, .4);
	border-radius: 4px;
	font-family: inherit;
	font-size: 13.5px;
	line-height: 1.4;
	box-shadow: none;
	outline: none;
	-webkit-appearance: none;
	appearance: none;
	transition: border-color .15s ease, box-shadow .15s ease;
}
.ragkb-page .ragkb-input::placeholder { color: inherit; opacity: .4; }
.ragkb-page .ragkb-input:hover:not(:disabled) { border-color: rgba(127, 127, 127, .62); }
.ragkb-page .ragkb-input:focus {
	border-color: #2f9472;
	box-shadow: 0 0 0 2px rgba(47, 148, 114, .22);
}
.ragkb-page .ragkb-input:disabled { opacity: .5; cursor: not-allowed; }
.ragkb-page select.ragkb-input {
	padding-right: 26px;
	background-image: url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23888' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
	background-repeat: no-repeat;
	background-position: right 10px center;
	background-color: rgba(127, 127, 127, .1);
}
.ragkb-page .ragkb-input--sm {
	width: auto;
	min-width: 118px;
	height: 30px;
	padding: 3px 24px 3px 8px;
	font-size: 12px;
	border-radius: 4px;
}
.ragkb-page .ragkb-checkbox {
	width: 16px;
	height: 16px;
	margin: 10px 0 0;
	accent-color: #2c8c69;
	cursor: pointer;
}
.ragkb-page .ragkb-checkbox:disabled { opacity: .5; cursor: not-allowed; }
.ragkb-row--actions { padding-top: 18px; }
.ragkb-field--buttons {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px;
}
.ragkb-note {
	margin: 14px 0 0 246px;
	max-width: 520px;
	font-size: 12px;
	line-height: 1.65;
	opacity: .62;
}
.ragkb-banner {
	margin: 12px 0 0 246px;
	max-width: 520px;
	padding: 9px 12px;
	border-radius: 4px;
	font-size: 12.5px;
	line-height: 1.6;
	border: 1px solid rgba(217, 164, 65, .42);
	background: rgba(217, 164, 65, .12);
}
.ragkb-test-result {
	margin: 12px 0 0 246px;
	max-width: 520px;
	padding: 8px 11px;
	border-radius: 4px;
	font-size: 12.5px;
	line-height: 1.6;
	word-break: break-word;
	border: 1px solid transparent;
}
.ragkb-test-result:empty { display: none; }
.ragkb-test-result--pending { background: rgba(127, 127, 127, .12); border-color: rgba(127, 127, 127, .26); }
.ragkb-test-result--ok { color: #2eb67d; background: rgba(46, 182, 125, .12); border-color: rgba(46, 182, 125, .35); }
.ragkb-test-result--fail { color: #e0665a; background: rgba(224, 102, 90, .12); border-color: rgba(224, 102, 90, .35); }

/* ---- logs -------------------------------------------------------------- */
.ragkb-page .ragkb-log {
	margin: 14px 0 0;
	padding: 12px 14px;
	min-height: 96px;
	max-height: 340px;
	overflow: auto;
	border-radius: 4px;
	border: 1px solid rgba(0, 0, 0, .38);
	background: rgba(18, 24, 21, .94);
	color: #d5dfd8;
	font-family: "Cascadia Code", "JetBrains Mono", "SFMono-Regular", Consolas, "Liberation Mono", "Courier New", monospace;
	font-size: 12px;
	line-height: 1.6;
	white-space: pre-wrap;
	word-break: break-word;
	overflow-wrap: anywhere;
	tab-size: 4;
}

/* ---- responsive -------------------------------------------------------- */
@media (max-width: 760px) {
	.ragkb-page { padding: 4px 2px 28px; }
	.ragkb-titlebar { font-size: 19px; padding: 10px 14px; }
	.ragkb-row { display: block; padding-top: 15px; }
	.ragkb-row-label {
		display: block;
		width: auto;
		flex: none;
		padding: 0 0 6px 0;
		text-align: left;
		line-height: 1.5;
	}
	.ragkb-field { max-width: none; }
	.ragkb-subhead { padding-left: 0; margin-top: 20px; }
	.ragkb-banner, .ragkb-note, .ragkb-test-result { margin-left: 0; max-width: none; }
	.ragkb-row--actions .ragkb-row-label { display: none; }
	.ragkb-row--actions { padding-top: 16px; }
}
`;

var state = {
	status: null,
	settings: null,
	settingsLoaded: false,
	settingsLoading: false,
	settingsDisabled: true,
	testing: false,
	busySettings: false,
	busy: false,
	pollBusy: false,
	logsBusy: false,
	logLines: '200',
	clearKey: false,
	cfgInitialized: false,
	enabledInitialized: false,
	pollAdded: false,
	visibilityBound: false,
	refs: {}
};

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function delay(ms) {
	return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

function notify(title, msg, type) {
	try {
		ui.addNotification(title, E('p', {}, String(msg == null ? '' : msg)), type || 'info');
	} catch (e) { /* notifications are best-effort */ }
}

function isDocumentVisible() {
	return !(typeof document !== 'undefined' && document.visibilityState === 'hidden');
}

function errText(res) {
	if (!res) return '未知错误';
	if (res.error) return res.error.message || res.error.code || '请求失败';
	if (res.message) return res.message;
	try { return JSON.stringify(res); } catch (e) { return String(res); }
}

function fmtBytes(n) {
	n = Number(n) || 0;
	if (n < 1024) return n + ' B';
	if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
	if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
	return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function fmtUptime(sec) {
	sec = Math.max(0, Math.floor(Number(sec) || 0));
	var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
	if (h > 0) return h + ' 小时 ' + m + ' 分';
	if (m > 0) return m + ' 分 ' + s + ' 秒';
	return s + ' 秒';
}

function textInput(id, value, attrs) {
	var a = {
		id: id,
		type: 'text',
		'class': 'ragkb-input',
		value: value == null ? '' : String(value),
		autocomplete: 'off',
		spellcheck: 'false'
	};
	if (attrs) {
		for (var k in attrs) {
			if (Object.prototype.hasOwnProperty.call(attrs, k)) a[k] = attrs[k];
		}
	}
	return E('input', a);
}

/** A label-left / field-right row, with an optional hint under the field. */
function row(id, label, control, hint) {
	var fieldChildren = [ control ];
	if (hint) {
		var hintNode = (typeof hint === 'string') ? E('div', { 'class': 'ragkb-row-hint' }, hint) : hint;
		fieldChildren.push(hintNode);
	}
	return E('div', { 'class': 'ragkb-row' }, [
		E('label', { 'class': 'ragkb-row-label', 'for': id }, label),
		E('div', { 'class': 'ragkb-field' }, fieldChildren)
	]);
}

function actionRow(buttons) {
	return E('div', { 'class': 'ragkb-row ragkb-row--actions' }, [
		E('span', { 'class': 'ragkb-row-label' }),
		E('div', { 'class': 'ragkb-field ragkb-field--buttons' }, buttons)
	]);
}

// ---------------------------------------------------------------------------
// config (UCI) helpers
// ---------------------------------------------------------------------------

function populateConfig(cfg) {
	var r = state.refs;
	if (!r || !r.host || !cfg) return;
	r.host.value = cfg.host || '';
	r.port.value = cfg.port != null ? String(cfg.port) : '';
	r.python.value = cfg.python || '';
	r.appDir.value = cfg.app_dir || '';
	r.dataDir.value = cfg.data_dir || '';
	r.logFile.value = cfg.log_file || '';
	r.waitMount.value = cfg.wait_mount != null ? String(cfg.wait_mount) : '20';
	r.seed.checked = String(cfg.seed) !== '0';
}

function validateConfig(c) {
	if (!c.host) return '监听地址不能为空。';
	if (/\s/.test(c.host)) return '监听地址不能包含空白字符。';
	if (!/^[0-9]+$/.test(c.port) || Number(c.port) < 1 || Number(c.port) > 65535)
		return '端口必须是 1–65535 的整数。';
	if (!/^[0-9]+$/.test(c.wait_mount) || Number(c.wait_mount) < 0 || Number(c.wait_mount) > 300)
		return '挂载等待必须是 0–300 的整数（秒）。';
	var paths = [
		[ 'app_dir', '项目目录' ],
		[ 'data_dir', '数据目录' ],
		[ 'python', 'Python 解释器' ],
		[ 'log_file', '日志文件' ]
	];
	for (var i = 0; i < paths.length; i++) {
		if (!c[paths[i][0]].startsWith('/')) return paths[i][1] + '必须是以 / 开头的绝对路径。';
	}
	return null;
}

function handleSaveConfig() {
	if (state.busy) return;
	var r = state.refs;
	var c = {
		host: r.host.value.trim(),
		port: String(r.port.value).trim(),
		app_dir: r.appDir.value.trim(),
		data_dir: r.dataDir.value.trim(),
		python: r.python.value.trim(),
		seed: r.seed.checked ? '1' : '0',
		wait_mount: String(r.waitMount.value).trim(),
		log_file: r.logFile.value.trim(),
		enabled: r.enabled.checked ? '1' : '0'
	};
	var bad = validateConfig(c);
	if (bad) { notify('无法保存', bad, 'warning'); return; }

	state.busy = true;
	updateStatusButtons();

	callSaveConfig(c.host, c.port, c.app_dir, c.data_dir, c.python, c.seed, c.wait_mount, c.log_file, c.enabled)
		.then(function(res) {
			if (res && res.config) {
				populateConfig(res.config);
				if (typeof res.enabled === 'boolean') r.enabled.checked = res.enabled;
				state.cfgInitialized = true;
				state.enabledInitialized = true;
			}
			if (res && res.ok) {
				notify('已保存并应用', res.message || '配置已保存，服务已重启。', 'info');
				state.settingsLoaded = false;
				return delay(1000)
					.then(function() { return refreshStatus(); })
					.then(function() { return refreshSettings(); })
					.then(function() { refreshLogs(); });
			}
			notify('保存失败', errText(res), 'error');
		})
		.catch(function(err) {
			notify('保存失败', err && err.message ? err.message : String(err), 'error');
		})
		.then(function() {
			state.busy = false;
			updateStatusButtons();
		});
}

// ---------------------------------------------------------------------------
// service control
// ---------------------------------------------------------------------------

function handleService(action) {
	if (state.busy) return;
	state.busy = true;
	updateStatusButtons();

	var p;
	if (action === 'start') p = callStart();
	else if (action === 'stop') p = callStop();
	else p = callRestart();

	p.then(function(res) {
		if (res && res.ok) {
			var msg = action === 'stop' ? '服务已停止。' : (action === 'start' ? '已发送启动指令。' : '已发送重启指令。');
			notify('知渊知识库', msg, 'info');
		} else {
			notify('操作失败', errText(res), 'error');
		}
		return delay(action === 'stop' ? 350 : 900);
	}).catch(function(err) {
		notify('操作失败', err && err.message ? err.message : String(err), 'error');
	}).then(function() {
		state.busy = false;
		return refreshStatus();
	}).then(function() {
		if (action !== 'stop') {
			state.settingsLoaded = false;
			refreshSettings();
		}
		refreshLogs();
	});
}

function updateStatusButtons() {
	var r = state.refs;
	if (!r || !r.btnStart) return;
	var s = state.status;
	var known = !!(s && s.ok !== false);
	var running = !!(known && s.running);

	// While running: open Web UI + restart + stop.  While stopped: start only.
	r.openLink.style.display = (known && running) ? '' : 'none';
	r.btnRestart.style.display = (known && running) ? '' : 'none';
	r.btnStop.style.display = (known && running) ? '' : 'none';
	r.btnStart.style.display = (known && !running) ? '' : 'none';

	r.btnStart.disabled = state.busy;
	r.btnStop.disabled = state.busy;
	r.btnRestart.disabled = state.busy;
	r.openLink.style.pointerEvents = state.busy ? 'none' : '';
	r.openLink.style.opacity = state.busy ? '.5' : '';

	if (r.btnSaveCfg) {
		r.btnSaveCfg.disabled = state.busy;
		r.btnSaveCfg.textContent = state.busy ? '正在应用…' : '保存并应用';
	}
}

function refreshStatus() {
	if (state.pollBusy) return Promise.resolve();
	state.pollBusy = true;
	return callStatus()
		.then(function(res) { applyStatus(res); })
		.catch(function(err) { applyStatus({ ok: false, message: err && err.message ? err.message : String(err) }); })
		.then(function() { state.pollBusy = false; });
}

function applyStatus(res) {
	state.status = res || null;
	var r = state.refs;
	if (!r || !r.runState) return;

	var s = res;
	if (!s || s.ok === false) {
		r.runState.className = 'ragkb-runstate ragkb-runstate--error';
		r.runStateText.textContent = '无法读取状态';
		r.statusMeta.textContent = '';
		r.statusDetail.textContent = (s && s.message) ? s.message : '请确认 luci-app-ragkb 已安装、rpcd 已重载且具有访问权限。';
		r.openLink.style.display = 'none';
		r.btnStart.style.display = 'none';
		r.btnStop.style.display = 'none';
		r.btnRestart.style.display = 'none';
		updateStatusButtons();
		return;
	}

	var running = !!s.running;
	var health = s.health || null;
	var kbs = s.kbs || null;
	var starting = running && !health;

	if (starting) {
		r.runState.className = 'ragkb-runstate ragkb-runstate--starting';
		r.runStateText.textContent = '知渊启动中…';
	} else if (running) {
		r.runState.className = 'ragkb-runstate ragkb-runstate--running';
		r.runStateText.textContent = '知渊运行中';
	} else {
		r.runState.className = 'ragkb-runstate ragkb-runstate--stopped';
		r.runStateText.textContent = '知渊已停止';
	}

	var detail;
	if (!running) {
		detail = '服务未运行。点击「启动」，或修改设置后点击「保存并应用」即可启动。';
	} else if (!health) {
		detail = '进程已启动（PID ' + (s.pids || []).join(', ') + '），正在等待健康检查响应；若长时间如此请查看下方日志。';
	} else {
		var modeText = (health.mode === 'llm')
			? ('问答模式：大模型归纳（' + (health.model || '未命名模型') + '）')
			: '问答模式：本地抽取式（未配置大模型）';
		detail = '版本 ' + (health.version || '—') + ' · ' + modeText;
	}
	r.statusDetail.textContent = detail;

	// One compact meta line instead of many chips: keeps the header airy.
	var meta = [];
	if (running) {
		meta.push('PID ' + (s.pids || []).join(', '));
		if (s.uptime_sec != null) meta.push('已运行 ' + fmtUptime(s.uptime_sec));
	}
	meta.push('端口 ' + (s.config && s.config.port ? s.config.port : '—'));
	meta.push('开机自启：' + (s.enabled ? '是' : '否'));
	if (kbs && Array.isArray(kbs.items)) {
		var docs = 0, chunks = 0;
		kbs.items.forEach(function(k) {
			docs += Number(k.doc_count) || 0;
			chunks += Number(k.chunk_count) || 0;
		});
		meta.push(kbs.items.length + ' 个知识库 / ' + docs + ' 篇文档 / ' + chunks + ' 个片段');
	}
	if (s.data_bytes != null) meta.push('数据占用 ' + fmtBytes(s.data_bytes));
	r.statusMeta.textContent = meta.join(' · ');

	if (running && s.config && s.config.port) {
		r.openLink.href = 'http://' + window.location.hostname + ':' + s.config.port + '/';
	} else {
		r.openLink.removeAttribute('href');
	}

	if (s.config && !state.cfgInitialized) {
		populateConfig(s.config);
		state.cfgInitialized = true;
	}
	if (!state.enabledInitialized) {
		r.enabled.checked = !!s.enabled;
		state.enabledInitialized = true;
	}

	var available = running && !!health;
	if (!available) {
		state.settingsLoaded = false;
		showSettingsBanner('服务未运行或尚未就绪，启动后会自动读取模型与检索设置。');
	}
	setSettingsDisabled(!available);
	if (available && !state.settingsLoaded && !state.settingsLoading) {
		refreshSettings();
	}

	updateStatusButtons();
	updateKeyHint();
}

// ---------------------------------------------------------------------------
// model & retrieval settings (proxied to the local HTTP API /api/settings)
// ---------------------------------------------------------------------------

function showSettingsBanner(text) {
	var r = state.refs;
	if (!r || !r.settingsBanner) return;
	r.settingsBanner.textContent = text;
	r.settingsBanner.style.display = '';
}

function hideSettingsBanner() {
	var r = state.refs;
	if (r && r.settingsBanner) r.settingsBanner.style.display = 'none';
}

function setSettingsDisabled(disabled) {
	state.settingsDisabled = !!disabled;
	updateSettingsControls();
}

function updateSettingsControls() {
	var r = state.refs;
	if (!r || !r.settingsInputs) return;
	var disabled = state.settingsDisabled || state.busySettings;
	r.settingsInputs.forEach(function(el) { if (el) el.disabled = disabled; });
	if (r.btnTest) r.btnTest.disabled = disabled || state.testing || state.busySettings;
	if (r.btnSaveSettings) {
		r.btnSaveSettings.disabled = disabled || state.busySettings;
		r.btnSaveSettings.textContent = state.busySettings ? '正在保存…' : '保存模型与检索设置';
	}
	if (r.btnClearKey) {
		var has = !!(state.settings && state.settings.llm && state.settings.llm.api_key_set);
		r.btnClearKey.style.display = has ? '' : 'none';
		r.btnClearKey.disabled = disabled || !has;
		r.btnClearKey.textContent = state.clearKey ? '取消清除密钥' : '清除已保存密钥';
	}
}

function updateKeyHint() {
	var r = state.refs;
	if (!r || !r.keyHint) return;
	var llm = state.settings && state.settings.llm ? state.settings.llm : null;
	var hasSaved = !!(llm && llm.api_key_set);
	var typed = r.llmApiKey && r.llmApiKey.value ? r.llmApiKey.value.trim() : '';
	if (typed) {
		r.llmApiKey.placeholder = '输入新的 API Key（将覆盖已保存的密钥）';
		r.keyHint.textContent = '保存后将使用新输入的密钥；留空则保持现有密钥不变。';
	} else if (hasSaved && state.clearKey) {
		r.llmApiKey.placeholder = '已保存 · ' + (llm.api_key_masked || '******');
		r.keyHint.textContent = '保存后将清除已保存的密钥；点击「取消清除密钥」可撤销。';
	} else if (hasSaved) {
		r.llmApiKey.placeholder = '已保存 · ' + (llm.api_key_masked || '******') + '（留空保持不变）';
		r.keyHint.textContent = '已保存密钥；API Key 只保存在路由器本机的 data/settings.json，接口始终脱敏返回。';
	} else {
		r.llmApiKey.placeholder = '输入 API Key（仅保存在本机）';
		r.keyHint.textContent = '尚未配置密钥。配置后问题与检索片段会发送到该模型服务；不配置则使用本地抽取式回答。';
	}
	if (r.btnClearKey) {
		r.btnClearKey.style.display = hasSaved ? '' : 'none';
		r.btnClearKey.textContent = state.clearKey ? '取消清除密钥' : '清除已保存密钥';
	}
}

function populateSettings(pub) {
	var r = state.refs;
	var llm = pub.llm || {};
	var ret = pub.retrieval || {};
	state.settings = pub;
	state.settingsLoaded = true;
	state.clearKey = false;

	r.llmBaseUrl.value = llm.base_url || '';
	r.llmApiKey.value = '';
	r.llmModel.value = llm.model || '';
	r.llmTemp.value = llm.temperature != null ? String(llm.temperature) : '0.2';
	r.topK.value = ret.top_k != null ? String(ret.top_k) : '5';
	r.chunkSize.value = ret.chunk_size != null ? String(ret.chunk_size) : '600';
	r.chunkOverlap.value = ret.chunk_overlap != null ? String(ret.chunk_overlap) : '80';
	r.minScore.value = ret.min_score != null ? String(ret.min_score) : '0.12';
	r.testResult.textContent = '';
	r.testResult.className = 'ragkb-test-result';

	hideSettingsBanner();
	updateKeyHint();
	updateSettingsControls();
}

function refreshSettings() {
	if (state.settingsLoading) return Promise.resolve();
	state.settingsLoading = true;
	return callGetSettings().then(function(res) {
		if (res && res.llm && res.retrieval) {
			populateSettings(res);
		} else {
			state.settings = null;
			state.settingsLoaded = false;
			showSettingsBanner('读取设置失败：' + errText(res) + '（服务未运行或尚未就绪时属正常，启动后会自动重试）');
			updateSettingsControls();
		}
	}).catch(function(err) {
		state.settings = null;
		state.settingsLoaded = false;
		showSettingsBanner('读取设置失败：' + (err && err.message ? err.message : String(err)));
		updateSettingsControls();
	}).then(function() {
		state.settingsLoading = false;
	});
}

function collectSettingsPayload() {
	var r = state.refs;
	var baseUrl = r.llmBaseUrl.value.trim();
	var model = r.llmModel.value.trim();
	var keyTyped = r.llmApiKey.value.trim();
	var temp = Number(r.llmTemp.value);
	var topK = Number(r.topK.value);
	var chunkSize = Number(r.chunkSize.value);
	var overlap = Number(r.chunkOverlap.value);
	var minScore = Number(r.minScore.value);

	if (baseUrl && !/^https?:\/\/[^\s]+$/i.test(baseUrl)) return { error: 'API Base URL 需以 http:// 或 https:// 开头。' };
	if (r.llmTemp.value === '' || !isFinite(temp) || temp < 0 || temp > 2) return { error: '温度需在 0–2 之间。' };
	if (!isFinite(topK) || Math.floor(topK) !== topK || topK < 1 || topK > 10) return { error: 'Top K 需为 1–10 的整数。' };
	if (!isFinite(chunkSize) || Math.floor(chunkSize) !== chunkSize || chunkSize < 200 || chunkSize > 2000) return { error: '分块大小需为 200–2000 的整数。' };
	if (!isFinite(overlap) || Math.floor(overlap) !== overlap || overlap < 0 || overlap > 500) return { error: '分块重叠需为 0–500 的整数。' };
	if (overlap >= chunkSize) return { error: '分块重叠必须小于分块大小。' };
	if (r.minScore.value === '' || !isFinite(minScore) || minScore < 0 || minScore > 1) return { error: '相关度阈值需在 0–1 之间。' };

	var llm = { base_url: baseUrl, model: model, temperature: temp };
	if (keyTyped) llm.api_key = keyTyped;
	else if (state.clearKey) llm.api_key = '';

	return {
		payload: {
			llm: llm,
			retrieval: { top_k: topK, chunk_size: chunkSize, chunk_overlap: overlap, min_score: minScore }
		}
	};
}

function handleSaveSettings() {
	if (state.busySettings || state.testing) return;
	var got = collectSettingsPayload();
	if (got.error) { notify('无法保存', got.error, 'warning'); return; }

	state.busySettings = true;
	updateSettingsControls();

	callPutSettings(JSON.stringify(got.payload))
		.then(function(res) {
			if (res && res.llm && res.retrieval) {
				populateSettings(res);
				notify('设置已保存', '模型与检索设置已保存并立即生效。', 'info');
				refreshStatus();
			} else {
				notify('保存失败', errText(res), 'error');
			}
		})
		.catch(function(err) {
			notify('保存失败', err && err.message ? err.message : String(err), 'error');
		})
		.then(function() {
			state.busySettings = false;
			updateSettingsControls();
		});
}

function showTestResult(text, cls) {
	var r = state.refs;
	if (!r || !r.testResult) return;
	r.testResult.textContent = text;
	r.testResult.className = 'ragkb-test-result ragkb-test-result--' + (cls || 'pending');
}

function handleTestConnection() {
	if (state.testing || state.busySettings) return;
	var r = state.refs;
	var llm = {};
	var baseUrl = r.llmBaseUrl.value.trim();
	var model = r.llmModel.value.trim();
	var keyTyped = r.llmApiKey.value.trim();
	if (baseUrl) llm.base_url = baseUrl;
	if (model) llm.model = model;
	if (keyTyped) llm.api_key = keyTyped;

	state.testing = true;
	updateSettingsControls();
	showTestResult('正在测试连接…', 'pending');

	callTestConnection(JSON.stringify({ llm: llm }))
		.then(function(res) {
			if (res && res.ok) {
				var msg = '连接成功' + (res.latency_ms != null ? '（' + res.latency_ms + ' ms）' : '') + (res.message ? '：' + res.message : '');
				if (Array.isArray(res.models) && res.models.length) {
					msg += ' · 可用模型示例：' + res.models.slice(0, 4).join('、');
				}
				showTestResult(msg, 'ok');
			} else {
				showTestResult('连接失败：' + errText(res), 'fail');
			}
		})
		.catch(function(err) {
			showTestResult('连接失败：' + (err && err.message ? err.message : String(err)), 'fail');
		})
		.then(function() {
			state.testing = false;
			updateSettingsControls();
		});
}

// ---------------------------------------------------------------------------
// logs
// ---------------------------------------------------------------------------

function applyLogs(res) {
	var r = state.refs;
	if (!r || !r.logPre) return;
	if (res && res.ok) {
		var lines = Array.isArray(res.lines) ? res.lines : [];
		r.logPre.textContent = lines.length ? lines.join('\n') : '（暂无日志）';
		r.logPre.scrollTop = r.logPre.scrollHeight;
	} else if (res) {
		r.logPre.textContent = '读取日志失败：' + errText(res);
	}
}

function refreshLogs() {
	if (state.logsBusy) return Promise.resolve();
	state.logsBusy = true;
	return callLogs(String(state.logLines))
		.then(function(res) { applyLogs(res); })
		.catch(function(err) {
			var r = state.refs;
			if (r && r.logPre) r.logPre.textContent = '读取日志失败：' + (err && err.message ? err.message : String(err));
		})
		.then(function() { state.logsBusy = false; });
}

function handleClearLogs() {
	if (state.logsBusy) return;
	callClearLogs().then(function(res) {
		if (res && res.ok) {
			notify('日志已清空', '已清空当前日志文件。', 'info');
			refreshLogs();
		} else {
			notify('清空失败', errText(res), 'error');
		}
	}).catch(function(err) {
		notify('清空失败', err && err.message ? err.message : String(err), 'error');
	});
}

// ---------------------------------------------------------------------------
// view
// ---------------------------------------------------------------------------

return view.extend({
	load: function() {
		state.status = null;
		state.settings = null;
		state.settingsLoaded = false;
		state.settingsLoading = false;
		state.settingsDisabled = true;
		state.testing = false;
		state.busySettings = false;
		state.busy = false;
		state.pollBusy = false;
		state.logsBusy = false;
		state.clearKey = false;
		state.cfgInitialized = false;
		state.enabledInitialized = false;
		state.refs = {};

		var statusP = callStatus().catch(function(err) {
			return { ok: false, message: err && err.message ? err.message : String(err) };
		});
		var logsP = callLogs('200').catch(function(err) {
			return { ok: false, lines: [], message: err && err.message ? err.message : String(err) };
		});
		return Promise.all([statusP, logsP]);
	},

	render: function(data) {
		var statusRes = data[0];
		var logsRes = data[1];
		var r = state.refs;

		// ---- top: title + description + status line ----------------------
		r.runStateText = E('span', {}, '读取中…');
		r.runState = E('span', { 'class': 'ragkb-runstate ragkb-runstate--unknown', 'id': 'ragkb-runstate' }, r.runStateText);
		r.openLink = E('a', {
			'class': 'ragkb-btn ragkb-btn--primary',
			'id': 'ragkb-open-link',
			'target': '_blank',
			'rel': 'noopener',
			'href': '#',
			'title': '在新标签页打开知渊问答界面'
		}, '打开 Web 界面 ↗');
		r.btnStart = E('button', { 'type': 'button', 'class': 'ragkb-btn ragkb-btn--primary', 'id': 'ragkb-btn-start', click: function() { handleService('start'); } }, '启动');
		r.btnStop = E('button', { 'type': 'button', 'class': 'ragkb-btn', 'id': 'ragkb-btn-stop', click: function() { handleService('stop'); } }, '停止');
		r.btnRestart = E('button', { 'type': 'button', 'class': 'ragkb-btn', 'id': 'ragkb-btn-restart', click: function() { handleService('restart'); } }, '重启');
		r.statusMeta = E('div', { 'class': 'ragkb-meta', 'id': 'ragkb-status-meta' });
		r.statusDetail = E('div', { 'class': 'ragkb-status-detail' }, '正在读取服务状态…');

		var statusBlock = E('div', { 'class': 'ragkb-statusblock', 'id': 'ragkb-status-card' }, [
			E('div', { 'class': 'ragkb-statusline' }, [
				r.runState,
				E('div', { 'class': 'ragkb-actions' }, [ r.openLink, r.btnRestart, r.btnStop, r.btnStart ])
			]),
			r.statusMeta,
			r.statusDetail
		]);

		// ---- basic settings (UCI) -----------------------------------------
		r.host = textInput('ragkb-host', '', { placeholder: '0.0.0.0' });
		r.port = textInput('ragkb-port', '', { type: 'number', min: '1', max: '65535', placeholder: '18760' });
		r.python = textInput('ragkb-python', '', { placeholder: '/usr/bin/python3' });
		r.appDir = textInput('ragkb-app-dir', '', { placeholder: '/mnt/sda1/rag-kb' });
		r.dataDir = textInput('ragkb-data-dir', '', { placeholder: '/mnt/sda1/rag-kb-data' });
		r.logFile = textInput('ragkb-log-file', '', { placeholder: '/var/log/ragkb.log' });
		r.waitMount = textInput('ragkb-wait-mount', '', { type: 'number', min: '0', max: '300', placeholder: '20' });
		r.enabled = E('input', { id: 'ragkb-enabled', type: 'checkbox', 'class': 'ragkb-checkbox' });
		r.seed = E('input', { id: 'ragkb-seed', type: 'checkbox', 'class': 'ragkb-checkbox' });
		r.btnSaveCfg = E('button', { 'type': 'button', 'class': 'ragkb-btn ragkb-btn--primary', 'id': 'ragkb-btn-save-config', click: handleSaveConfig }, '保存并应用');

		var configSection = E('div', { 'class': 'ragkb-section', 'id': 'ragkb-config-card' }, [
			E('div', { 'class': 'ragkb-section-head' }, [
				E('h3', { 'class': 'ragkb-section-title' }, '基本设置'),
				E('span', { 'class': 'ragkb-section-sub' }, '写入 /etc/config/ragkb，保存后自动重启服务')
			]),
			row('ragkb-host', '监听地址', r.host, '0.0.0.0 表示所有网卡（局域网可访问）；仅本机使用可填 127.0.0.1'),
			row('ragkb-port', '端口', r.port, '默认 18760；修改后需用新端口访问知渊'),
			row('ragkb-python', 'Python 解释器', r.python, '默认 /usr/bin/python3；Entware 可填 /opt/bin/python3'),
			row('ragkb-wait-mount', '挂载等待（秒）', r.waitMount, '开机时等待 USB 挂载的最长秒数'),
			row('ragkb-app-dir', '项目目录', r.appDir, '包含 app/、frontend/、samples/ 的目录'),
			row('ragkb-data-dir', '数据目录', r.dataDir, '知识库数据库与上传原文；建议放在 ext4 的 USB 分区'),
			row('ragkb-log-file', '日志文件', r.logFile, '默认 /var/log/ragkb.log（tmpfs，重启后清空）'),
			row('ragkb-enabled', '开机自启', r.enabled, '重启路由器后自动启动知渊服务'),
			row('ragkb-seed', '首次启动导入示例文档', r.seed, '仅当数据目录为空时生效；取消勾选则首次启动为空知识库'),
			actionRow([ r.btnSaveCfg ])
		]);

		// ---- model & retrieval settings -----------------------------------
		r.settingsBanner = E('div', { 'class': 'ragkb-banner', 'id': 'ragkb-settings-banner' }, '服务未运行或尚未就绪，启动后会自动读取模型与检索设置。');

		r.llmBaseUrl = textInput('ragkb-llm-base-url', '', { placeholder: 'https://api.deepseek.com/v1' });
		r.llmApiKey = E('input', {
			id: 'ragkb-llm-api-key',
			type: 'password',
			'class': 'ragkb-input',
			value: '',
			autocomplete: 'new-password',
			spellcheck: 'false',
			'input': function() {
				if (state.refs.llmApiKey && state.refs.llmApiKey.value.trim()) state.clearKey = false;
				updateKeyHint();
			}
		});
		r.llmModel = textInput('ragkb-llm-model', '', { placeholder: 'deepseek-chat' });
		r.llmTemp = textInput('ragkb-llm-temperature', '0.2', { type: 'number', step: '0.1', min: '0', max: '2' });
		r.topK = textInput('ragkb-retrieval-top-k', '5', { type: 'number', min: '1', max: '10', step: '1' });
		r.chunkSize = textInput('ragkb-retrieval-chunk-size', '600', { type: 'number', min: '200', max: '2000', step: '10' });
		r.chunkOverlap = textInput('ragkb-retrieval-chunk-overlap', '80', { type: 'number', min: '0', max: '500', step: '10' });
		r.minScore = textInput('ragkb-retrieval-min-score', '0.12', { type: 'number', min: '0', max: '1', step: '0.01' });

		r.keyHint = E('div', { 'class': 'ragkb-row-hint' }, '');
		r.btnClearKey = E('button', {
			'type': 'button',
			'class': 'ragkb-linkbtn',
			'id': 'ragkb-btn-clear-key',
			click: function() {
				state.clearKey = !state.clearKey;
				if (state.clearKey && state.refs.llmApiKey) state.refs.llmApiKey.value = '';
				updateKeyHint();
			}
		}, '清除已保存密钥');

		r.testResult = E('div', { 'class': 'ragkb-test-result', 'id': 'ragkb-test-result' });
		r.btnTest = E('button', { 'type': 'button', 'class': 'ragkb-btn', 'id': 'ragkb-btn-test', click: handleTestConnection }, '测试连接');
		r.btnSaveSettings = E('button', { 'type': 'button', 'class': 'ragkb-btn ragkb-btn--primary', 'id': 'ragkb-btn-save-settings', click: handleSaveSettings }, '保存模型与检索设置');
		r.settingsInputs = [
			r.llmBaseUrl, r.llmApiKey, r.llmModel, r.llmTemp,
			r.topK, r.chunkSize, r.chunkOverlap, r.minScore
		];

		var keyRow = E('div', { 'class': 'ragkb-row' }, [
			E('label', { 'class': 'ragkb-row-label', 'for': 'ragkb-llm-api-key' }, 'API Key'),
			E('div', { 'class': 'ragkb-field' }, [ r.llmApiKey, r.keyHint, r.btnClearKey ])
		]);

		var settingsSection = E('div', { 'class': 'ragkb-section', 'id': 'ragkb-settings-card' }, [
			E('div', { 'class': 'ragkb-section-head' }, [
				E('h3', { 'class': 'ragkb-section-title' }, '模型与检索设置'),
				E('span', { 'class': 'ragkb-section-sub' }, '与知渊网页「设置」是同一份配置，保存后立即生效')
			]),
			r.settingsBanner,
			E('div', { 'class': 'ragkb-subhead' }, '模型服务（OpenAI 兼容接口，可选）'),
			row('ragkb-llm-base-url', 'API Base URL', r.llmBaseUrl, '例如 https://api.deepseek.com/v1，或本机 Ollama http://127.0.0.1:11434/v1'),
			keyRow,
			row('ragkb-llm-model', '模型名称', r.llmModel, '例如 deepseek-chat、gpt-4o-mini、qwen2.5:7b'),
			row('ragkb-llm-temperature', '温度', r.llmTemp, '知识库问答建议 0–0.3，默认 0.2'),
			E('div', { 'class': 'ragkb-subhead' }, '检索参数'),
			row('ragkb-retrieval-top-k', 'Top K', r.topK, '每次问答最多送入上下文的片段数（1–10）'),
			row('ragkb-retrieval-chunk-size', '分块大小（字符）', r.chunkSize, '200–2000；仅对新导入文档生效'),
			row('ragkb-retrieval-chunk-overlap', '分块重叠（字符）', r.chunkOverlap, '0–500，且必须小于分块大小'),
			row('ragkb-retrieval-min-score', '相关度阈值', r.minScore, '0–1，默认 0.12；低于该值的片段不参与回答'),
			E('div', { 'class': 'ragkb-note' }, '修改分块大小或重叠后，已有文档需在知渊网页的知识库菜单中执行「重建索引」。'),
			r.testResult,
			actionRow([ r.btnTest, r.btnSaveSettings ])
		]);

		// ---- logs ----------------------------------------------------------
		r.logSelect = E('select', {
			id: 'ragkb-log-lines',
			'class': 'ragkb-input ragkb-input--sm',
			'change': function() {
				state.logLines = r.logSelect.value;
				refreshLogs();
			}
		}, [
			E('option', { value: '100' }, '最近 100 行'),
			E('option', { value: '200' }, '最近 200 行'),
			E('option', { value: '500' }, '最近 500 行')
		]);
		r.logSelect.value = state.logLines;
		r.logPre = E('pre', { 'class': 'ragkb-log', 'id': 'ragkb-log' }, '正在读取日志…');
		r.btnRefreshLogs = E('button', { 'type': 'button', 'class': 'ragkb-btn ragkb-btn--sm', click: function() { refreshLogs(); } }, '刷新日志');
		r.btnClearLogs = E('button', { 'type': 'button', 'class': 'ragkb-btn ragkb-btn--sm', click: handleClearLogs }, '清空日志');

		var logSection = E('div', { 'class': 'ragkb-section', 'id': 'ragkb-log-card' }, [
			E('div', { 'class': 'ragkb-section-head' }, [
				E('h3', { 'class': 'ragkb-section-title' }, '服务日志'),
				E('div', { 'class': 'ragkb-btn-row' }, [ r.logSelect, r.btnRefreshLogs, r.btnClearLogs ])
			]),
			r.logPre
		]);

		// ---- page -----------------------------------------------------------
		var page = E('div', { 'class': 'ragkb-page', 'id': 'ragkb-page' }, [
			E('style', { 'type': 'text/css' }, PAGE_CSS),
			E('h2', { 'class': 'ragkb-titlebar' }, '知渊知识库'),
			E('p', { 'class': 'ragkb-desc' }, '本地优先的 RAG 知识库：导入文档、切块建索引、检索问答并标注出处。在这里可以启停服务、调整运行参数、查看日志，或点击「打开 Web 界面」直接进入问答页面。'),
			statusBlock,
			E('div', { 'class': 'ragkb-divider' }),
			configSection,
			settingsSection,
			logSection
		]);

		updateSettingsControls();
		applyLogs(logsRes);
		applyStatus(statusRes);

		if (!state.pollAdded) {
			poll.add(function() {
				// Do not touch rpcd at all while the browser tab is hidden.
				if (!isDocumentVisible()) return Promise.resolve();
				return refreshStatus();
			}, POLL_INTERVAL);
			state.pollAdded = true;
		}
		if (!state.visibilityBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
			document.addEventListener('visibilitychange', function() {
				if (!isDocumentVisible()) return;
				// Ignore the event if the user already navigated away from this view.
				if (typeof document.getElementById === 'function' && !document.getElementById('ragkb-page')) return;
				refreshStatus();
			});
			state.visibilityBound = true;
		}
		return page;
	}
});
