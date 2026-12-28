#!/bin/sh
# Offline test for the pure-shell parts of /usr/libexec/rpcd/ragkb.
#
# Requirements: POSIX sh + Python 3. Python is used ONLY by this test harness
# (creating fixtures, and validating the JSON output); the shell code under
# test ("status" / "list" / service actions) never invokes Python.
#
# Usage:  sh tests/test-rpcd-shell.sh
# Fixtures/outputs are left in projects/rag-kb/tests/_tmp/rpcd_shell_work/.

set -u

HERE=$(cd "${0%/*}" && pwd)
SCRIPT="$HERE/../root/usr/libexec/rpcd/ragkb"
WORK="$HERE/../../../tests/_tmp/rpcd_shell_work"

if command -v python >/dev/null 2>&1; then PY=python
elif command -v python3 >/dev/null 2>&1; then PY=python3
else echo "python not found"; exit 2; fi

"$PY" - "$WORK" "$SCRIPT" <<'PYEOF'
import json, os, shutil, sys
from pathlib import Path

work = Path(sys.argv[1])
script = Path(sys.argv[2])
if work.exists():
    shutil.rmtree(work)

bin_dir = work / "bin"
rc = work / "rc.d"
rc_empty = work / "rc_empty"
data = work / "data"
proc_run = work / "proc_running"
proc_stop = work / "proc_stopped"
for d in (bin_dir, rc, rc_empty, data, proc_run, proc_stop):
    d.mkdir(parents=True, exist_ok=True)

def stub(name, text):
    p = bin_dir / name
    p.write_text(text, encoding="utf-8", newline="\n")
    try:
        os.chmod(p, 0o755)
    except OSError:
        pass

# --- stub: uci -q get ragkb.main.<key> -------------------------------------
stub("uci", r'''#!/bin/sh
key="${3##*.}"
case "$key" in
  host) printf '%s\n' "${STUB_HOST:-0.0.0.0}" ;;
  port) printf '%s\n' "${STUB_PORT:-18760}" ;;
  app_dir) printf '%s\n' "${STUB_APP_DIR:-/mnt/sda1/rag-kb}" ;;
  data_dir) printf '%s\n' "${STUB_DATA_DIR}" ;;
  python) printf '%s\n' "${STUB_PYTHON:-/usr/bin/python3}" ;;
  seed) printf '1\n' ;;
  wait_mount) printf '20\n' ;;
  log_file) printf '/var/log/ragkb.log\n' ;;
  *) exit 1 ;;
esac
''')

# --- stub: tr '\0' ' ' (the only thing our status code uses from tr) -------
(bin_dir / "fake_tr.py").write_text(
    'import sys\nd = sys.stdin.buffer.read()\nsys.stdout.buffer.write(d.replace(b"\\x00", b" "))\n',
    encoding="utf-8",
)
stub("tr", '#!/bin/sh\nexec python "$STUB_BIN/fake_tr.py"\n')

# --- stub: du -sk <dir> -> "8<TAB>dir" --------------------------------------
stub("du", '#!/bin/sh\nprintf \'8\\t%s\\n\' "$2"\n')

# --- stub: wget (serves fixtures for /api/health and /api/kbs) --------------
(bin_dir / "fake_wget.py").write_text(r'''
import os, sys
url = sys.argv[-1]
log = os.environ.get("WGET_LOG")
if log:
    with open(log, "a", encoding="utf-8") as fh:
        fh.write(" ".join(sys.argv[1:]) + "\n")
if os.environ.get("WGET_FAIL") == "1":
    sys.exit(1)
if url.endswith("/api/health"):
    path = os.environ["FIX_HEALTH"]
elif url.endswith("/api/kbs"):
    path = os.environ["FIX_KBS"]
else:
    sys.exit(1)
sys.stdout.buffer.write(open(path, "rb").read())
''', encoding="utf-8")
stub("wget", '#!/bin/sh\nexec python "$STUB_BIN/fake_wget.py" "$@"\n')

# --- stub: trap Python: if "status" ever delegates to the configured Python
#     interpreter, this writes a marker file. ---------------------------------
stub("trap-python", '#!/bin/sh\nprintf "invoked %s\\n" "$*" >> "$PY_TRAP_LOG"\nexit 7\n')

# --- fixtures ----------------------------------------------------------------
(rc / "S95ragkb").write_text("", encoding="utf-8")
(data / "kb.sqlite3").write_bytes(b"x" * 8192)
(work / "health.json").write_text(json.dumps({
    "status": "ok", "version": "1.0.0", "mode": "extractive", "model": None, "llm_configured": False,
}), encoding="utf-8")
(work / "kbs.json").write_text(json.dumps({
    "items": [{"id": "kb_default", "name": "默认知识库", "doc_count": 3, "chunk_count": 24}],
}), encoding="utf-8")

def write_proc(root, with_app):
    for name in ("1234", "77", "99"):
        (root / name).mkdir(exist_ok=True)
    if with_app:
        (root / "1234" / "comm").write_text("python3\n", encoding="utf-8")
        (root / "1234" / "cmdline").write_bytes(
            b"/usr/bin/python3\x00/mnt/sda1/rag-kb/app/server.py\x00--port\x0018760\x00")
        fields = ["1234", "(python3)", "S"] + ["0"] * 18 + ["5000"] + ["0"] * 30
        (root / "1234" / "stat").write_text(" ".join(fields) + "\n", encoding="utf-8")
    (root / "77" / "comm").write_text("sh\n", encoding="utf-8")
    (root / "77" / "cmdline").write_bytes(b"sh\x00-c\x00echo /mnt/sda1/rag-kb/app/server.py\x00")
    (root / "99" / "comm").write_text("python3\n", encoding="utf-8")
    (root / "99" / "cmdline").write_bytes(b"python3\x00/opt/other/tool.py\x00")
    (root / "uptime").write_text("6000.00 10000.00\n", encoding="utf-8")

write_proc(proc_run, True)
write_proc(proc_stop, False)

# --- validator ----------------------------------------------------------------
(work / "check.py").write_text(r'''
import json, os, sys

mode = sys.argv[1]
raw = os.environ.get("OUT_JSON", "")
try:
    d = json.loads(raw)
except Exception as exc:
    print("output is not valid JSON: %r (%s)" % (raw[:200], exc), file=sys.stderr)
    sys.exit(1)

def expect(cond, msg):
    if not cond:
        print("  -> " + msg, file=sys.stderr)
        sys.exit(1)

if mode == "running":
    expect(d.get("ok") is True, "ok must be true")
    expect(d.get("running") is True, "running must be true")
    expect(d.get("pids") == [1234], "pids must be [1234], got %r" % (d.get("pids"),))
    expect(d.get("enabled") is True, "enabled must be true")
    expect(d.get("uptime_sec") == 5950, "uptime_sec must be 5950, got %r" % (d.get("uptime_sec"),))
    cfg = d.get("config") or {}
    expect(cfg.get("host") == "0.0.0.0" and cfg.get("port") == "18760", "config host/port mismatch: %r" % cfg)
    expect(cfg.get("app_dir") == "/mnt/sda1/rag-kb" and cfg.get("data_dir", "").endswith("/data"), "config paths mismatch: %r" % cfg)
    expect(cfg.get("python") == "/usr/bin/python3" and cfg.get("seed") == "1" and cfg.get("wait_mount") == "20" and cfg.get("log_file") == "/var/log/ragkb.log", "config fields mismatch: %r" % cfg)
    h = d.get("health") or {}
    expect(h.get("status") == "ok" and h.get("mode") == "extractive" and h.get("version") == "1.0.0", "health payload mismatch: %r" % h)
    k = d.get("kbs") or {}
    expect(isinstance(k.get("items"), list) and k["items"][0].get("doc_count") == 3, "kbs payload mismatch: %r" % k)
    expect(d.get("data_bytes") == 8192, "data_bytes must be 8192, got %r" % (d.get("data_bytes"),))
    expect(d.get("service_exists") is False, "service_exists should be false in this test env")
    log = os.environ.get("WGET_LOG", "")
    expect(log and os.path.exists(log), "wget stub log missing: %s" % log)
    lines = open(log, encoding="utf-8").read().splitlines()
    expect(any(l.endswith("/api/health") for l in lines) and any(l.endswith("/api/kbs") for l in lines),
           "expected health+kbs requests, got %r" % lines)
elif mode == "stopped":
    expect(d.get("ok") is True and d.get("running") is False and d.get("pids") == [], "should be stopped: %r" % d)
    expect(d.get("enabled") is True, "enabled should be true")
    expect(d.get("uptime_sec") == 0, "uptime should be 0")
    expect(d.get("health") is None and d.get("kbs") is None, "health/kbs must be null when stopped")
    log = os.environ.get("WGET_LOG", "")
    expect(not os.path.exists(log), "no HTTP request should be made while stopped (found %s)" % log)
elif mode == "http_fail":
    expect(d.get("ok") is True and d.get("running") is True and d.get("pids") == [1234], "running state expected")
    expect(d.get("health") is None and d.get("kbs") is None, "health/kbs must be null when HTTP fails")
    expect(d.get("uptime_sec") == 5950, "uptime expected")
elif mode == "custom":
    cfg = d.get("config") or {}
    expect(cfg.get("host") == "192.168.1.1" and cfg.get("port") == "18888", "custom host/port mismatch: %r" % cfg)
    expect(cfg.get("app_dir") == "/opt/rag" and cfg.get("data_dir") == "/opt/rag-data" and cfg.get("python") == "/opt/bin/python3", "custom paths mismatch: %r" % cfg)
    expect(d.get("running") is False and d.get("enabled") is False and d.get("health") is None and d.get("kbs") is None, "state mismatch: %r" % d)
    expect(d.get("data_bytes") == 8192, "du stub should yield 8192: %r" % (d.get("data_bytes"),))
elif mode == "list":
    need = {"status", "start", "stop", "restart", "enable", "disable", "save_config", "logs", "clear_logs", "get_settings", "put_settings", "test_connection"}
    expect(need.issubset(set(d.keys())), "missing methods: %r" % (need - set(d.keys())))
    expect(d["save_config"].get("enabled") == "string" and d["logs"].get("lines") == "string" and d["put_settings"].get("payload") == "string", "param table mismatch")
elif mode == "service_missing":
    expect(d.get("ok") is False and bool(d.get("message")), "expected ok:false with message, got %r" % d)
elif mode == "unknown":
    expect(d.get("ok") is False and d.get("message") == "unknown method", "unexpected: %r" % d)
else:
    expect(False, "unknown mode " + mode)
''', encoding="utf-8")

try:
    os.chmod(script, 0o755)
except OSError:
    pass
print("fixtures ready:", work)
PYEOF
if [ "$?" -ne 0 ]; then echo "fixture setup failed"; exit 2; fi

BIN="$WORK/bin"
PROC_RUN="$WORK/proc_running"
PROC_STOP="$WORK/proc_stopped"
RC="$WORK/rc.d"
RC_EMPTY="$WORK/rc_empty"
DATA="$WORK/data"

export STUB_BIN="$BIN"
export STUB_DATA_DIR="$DATA"
export FIX_HEALTH="$WORK/health.json"
export FIX_KBS="$WORK/kbs.json"
export PY_TRAP_LOG="$WORK/python_trap.log"
export PATH="$BIN:$PATH"

pass=0
fail=0
check_out() { # name mode
	if OUT_JSON="$OUT" "$PY" "$WORK/check.py" "$2" 2>"$WORK/check.err"; then
		pass=$((pass + 1))
		printf '[PASS] %s\n' "$1"
	else
		fail=$((fail + 1))
		printf '[FAIL] %s\n' "$1"
		while IFS= read -r line; do printf '       %s\n' "$line"; done < "$WORK/check.err"
	fi
}

# 1) running, healthy, uptime, config, kbs, data size, HTTP calls ---------------
OUT=$(RAGKB_PROC_DIR="$PROC_RUN" RAGKB_RC_DIR="$RC" WGET_LOG="$WORK/wget_running.log" "$SCRIPT" call status)
export WGET_LOG="$WORK/wget_running.log"
check_out "运行中：纯 Shell 汇总 PID / 运行时长 / 配置 / health / kbs / 数据占用" running
OUT=$(STUB_PYTHON="$BIN/trap-python" RAGKB_PROC_DIR="$PROC_RUN" RAGKB_RC_DIR="$RC" WGET_LOG="$WORK/wget_trap.log" "$SCRIPT" call status)
if [ -e "$WORK/python_trap.log" ]; then
	fail=$((fail + 1))
	printf '[FAIL] status 不应调用配置的 Python 解释器（trap 被触发）\n'
else
	pass=$((pass + 1))
	printf '[PASS] status 未调用配置的 Python 解释器（trap-python 未被触发）\n'
fi

# 2) stopped: no HTTP request at all -------------------------------------------
OUT=$(STUB_PYTHON="$BIN/trap-python" RAGKB_PROC_DIR="$PROC_STOP" RAGKB_RC_DIR="$RC" WGET_LOG="$WORK/wget_stopped.log" "$SCRIPT" call status)
export WGET_LOG="$WORK/wget_stopped.log"
check_out "已停止：pids 为空、不发 HTTP 请求、health / kbs 为 null" stopped

# 3) running but HTTP backend failing -> degrade to null -----------------------
OUT=$(STUB_PYTHON="$BIN/trap-python" RAGKB_PROC_DIR="$PROC_RUN" RAGKB_RC_DIR="$RC" WGET_FAIL=1 WGET_LOG="$WORK/wget_fail.log" "$SCRIPT" call status)
export WGET_LOG="$WORK/wget_fail.log"
export WGET_FAIL=1
check_out "HTTP 失败：进程仍算运行中，health / kbs 降级为 null" http_fail
unset WGET_FAIL

# 4) custom UCI values + autostart disabled -----------------------------------
OUT=$(STUB_HOST=192.168.1.1 STUB_PORT=18888 STUB_APP_DIR=/opt/rag STUB_DATA_DIR=/opt/rag-data STUB_PYTHON=/opt/bin/python3 RAGKB_PROC_DIR="$PROC_STOP" RAGKB_RC_DIR="$RC_EMPTY" "$SCRIPT" call status)
check_out "自定义 UCI 配置、端口与未启用开机自启均正确回显" custom

# 5) rpcd method table ---------------------------------------------------------
OUT=$("$SCRIPT" list)
check_out "list 输出完整 rpcd 方法表（纯 Shell）" list

# 6) unknown method -------------------------------------------------------------
OUT=$("$SCRIPT" call nope)
check_out "未知方法返回失败 JSON" unknown

# 7) service action without /etc/init.d/ragkb (only checked when absent) ------
if [ ! -e /etc/init.d/ragkb ]; then
	OUT=$("$SCRIPT" call start)
	check_out "call start 在缺少服务脚本时返回可读失败 JSON（不走 Python）" service_missing
else
	printf '[SKIP] /etc/init.d/ragkb exists on this machine; skipping missing-service check\n'
fi

printf '\n汇总：PASS %d / FAIL %d / 总计 %d\n' "$pass" "$fail" "$((pass + fail))"
printf '测试夹具目录（可删）：%s\n' "$WORK"
[ "$fail" -eq 0 ]
