#!/usr/bin/env python3
"""ragkb-ctl.py - backend used by the luci-app-ragkb rpcd shim.

Two calling conventions, both invoked by rpcd through /usr/libexec/rpcd/ragkb:

    ragkb-ctl.py list
        Prints the rpcd method table (JSON) on stdout.

    ragkb-ctl.py call <method>
        Reads the method arguments (JSON object) from stdin, executes the
        method and prints exactly one JSON object on stdout.

An rpcd method must never print anything else on stdout.  All output here is
serialised with ensure_ascii=True so the result is pure ASCII regardless of the
router's locale settings.  Standard library only (Python 3.8+).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

SERVICE = "/etc/init.d/ragkb"
UCI_CONFIG = "ragkb"

DEFAULTS = {
    "host": "0.0.0.0",
    "port": "18760",
    "app_dir": "/mnt/sda1/rag-kb",
    "data_dir": "/mnt/sda1/rag-kb-data",
    "python": "/usr/bin/python3",
    "seed": "1",
    "wait_mount": "20",
    "log_file": "/var/log/ragkb.log",
}

# rpcd "list" output.  All parameters are strings so the table is accepted by
# every rpcd version; structured values (settings payloads) are passed as
# JSON-encoded strings.
METHODS = {
    "status": {},
    "start": {},
    "stop": {},
    "restart": {},
    "enable": {},
    "disable": {},
    "save_config": {
        "host": "string",
        "port": "string",
        "app_dir": "string",
        "data_dir": "string",
        "python": "string",
        "seed": "string",
        "wait_mount": "string",
        "log_file": "string",
        "enabled": "string",
    },
    "logs": {"lines": "string"},
    "clear_logs": {},
    "get_settings": {},
    "put_settings": {"payload": "string"},
    "test_connection": {"payload": "string"},
}


# ---------------------------------------------------------------------------
# helpers: UCI / service / process
# ---------------------------------------------------------------------------


def _run(argv, timeout=30):
    """Run a command without a shell; never raises for missing binaries."""
    try:
        return subprocess.run(
            argv,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    except FileNotFoundError:
        return None
    except subprocess.TimeoutExpired:
        class _Timeout:
            returncode = 124
            stdout = ""
            stderr = "command timed out"

        return _Timeout()


def uci_get(option, default):
    res = _run(["uci", "-q", "get", "%s.main.%s" % (UCI_CONFIG, option)], timeout=5)
    if res is None or res.returncode != 0:
        return default
    value = (res.stdout or "").strip()
    return value if value != "" else default


def load_config():
    cfg = {}
    for key, default in DEFAULTS.items():
        cfg[key] = uci_get(key, default)
    return cfg


def service_pids(cfg):
    """PIDs of processes whose argv contains <app_dir>/app/server.py."""
    target = cfg["app_dir"].rstrip("/") + "/app/server.py"
    pids = []
    try:
        entries = os.listdir("/proc")
    except OSError:
        return pids
    for entry in entries:
        if not entry.isdigit():
            continue
        try:
            with open("/proc/%s/cmdline" % entry, "rb") as fh:
                raw = fh.read()
            cmdline = raw.replace(b"\x00", b" ").decode("utf-8", "replace")
        except OSError:
            continue
        if target in cmdline:
            try:
                pids.append(int(entry))
            except ValueError:
                pass
    return sorted(pids)


def service_enabled():
    rc_dir = "/etc/rc.d"
    try:
        names = os.listdir(rc_dir)
    except OSError:
        return False
    return any(n.startswith("S") and n.endswith("ragkb") for n in names)


def process_uptime(pid):
    try:
        with open("/proc/uptime", "r") as fh:
            uptime = float(fh.read().split()[0])
        with open("/proc/%d/stat" % pid, "r") as fh:
            data = fh.read()
        # Field 2 (comm) may contain spaces; parse fields after the last ')'.
        rparen = data.rfind(")")
        if rparen == -1:
            return 0
        rest = data[rparen + 2 :].split()
        # rest[0] is field 3 (state); field 22 (starttime) is rest[19].
        start_ticks = float(rest[19])
        seconds = uptime - start_ticks / 100.0
        return int(max(0, seconds))
    except Exception:
        return 0


def dir_size(path):
    total = 0
    try:
        for root, _dirs, files in os.walk(path):
            for name in files:
                try:
                    total += os.path.getsize(os.path.join(root, name))
                except OSError:
                    pass
    except OSError:
        pass
    return total


def connect_host(cfg):
    host = (cfg.get("host") or "").strip()
    if host in ("", "0.0.0.0", "::", "[::]"):
        return "127.0.0.1"
    return host


def api_call(cfg, method, path, payload=None, timeout=15.0):
    """Call the local Zhiyuan HTTP API and return parsed JSON.

    Errors are returned as {"error": {"code": ..., "message": ...}} so callers
    can simply return the object to the LuCI front-end.
    """
    host = connect_host(cfg)
    if ":" in host and not host.startswith("["):
        host = "[" + host + "]"
    url = "http://%s:%s%s" % (host, cfg.get("port", "18760"), path)
    headers = {"Accept": "application/json"}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
        if not raw:
            return {}
        return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = b""
        try:
            raw = exc.read()
        except Exception:
            pass
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {
                "error": {
                    "code": "http_error",
                    "message": "HTTP %s" % exc.code,
                }
            }
    except Exception as exc:  # URLError, socket.timeout, ValueError, ...
        return {
            "error": {
                "code": "service_unreachable",
                "message": "无法连接知渊服务（%s）：%s" % (url, exc),
            }
        }


def run_service(action):
    if not os.path.isfile(SERVICE):
        return {"ok": False, "message": "找不到 %s，请先安装 luci-app-ragkb" % SERVICE}
    res = _run([SERVICE, action], timeout=45)
    if res is None:
        return {"ok": False, "message": "无法执行 %s" % SERVICE}
    out = ((res.stdout or "") + (res.stderr or "")).strip()
    if res.returncode != 0:
        return {
            "ok": False,
            "message": out or "%s 失败（退出码 %s）" % (action, res.returncode),
        }
    return {"ok": True, "message": out}


# ---------------------------------------------------------------------------
# methods
# ---------------------------------------------------------------------------


def m_status(_args):
    cfg = load_config()
    pids = service_pids(cfg)
    running = bool(pids)
    health = None
    kbs = None
    if running:
        h = api_call(cfg, "GET", "/api/health", timeout=2.5)
        if isinstance(h, dict) and "error" not in h:
            health = h
        k = api_call(cfg, "GET", "/api/kbs", timeout=2.5)
        if isinstance(k, dict) and "error" not in k:
            kbs = k
    return {
        "ok": True,
        "running": running,
        "pids": pids,
        "enabled": service_enabled(),
        "uptime_sec": process_uptime(pids[0]) if pids else 0,
        "config": cfg,
        "health": health,
        "kbs": kbs,
        "data_bytes": dir_size(cfg["data_dir"]),
        "service_exists": os.path.isfile(SERVICE),
    }


def _service_action(action):
    res = run_service(action)
    if res.get("ok"):
        res["message"] = res.get("message") or "ok"
    return res


def m_start(_args):
    return _service_action("start")


def m_stop(_args):
    return _service_action("stop")


def m_restart(_args):
    return _service_action("restart")


def m_enable(_args):
    res = run_service("enable")
    if res.get("ok"):
        res["enabled"] = service_enabled()
    return res


def m_disable(_args):
    res = run_service("disable")
    if res.get("ok"):
        res["enabled"] = service_enabled()
    return res


def _s(args, key, default=""):
    value = args.get(key, default)
    if value is None:
        return default
    return str(value).strip()


def _valid_abs_path(value):
    return value.startswith("/") and "\n" not in value and "\r" not in value and "\x00" not in value and len(value) <= 512


def m_save_config(args):
    cfg = {
        "host": _s(args, "host", DEFAULTS["host"]),
        "port": _s(args, "port", DEFAULTS["port"]),
        "app_dir": _s(args, "app_dir", DEFAULTS["app_dir"]),
        "data_dir": _s(args, "data_dir", DEFAULTS["data_dir"]),
        "python": _s(args, "python", DEFAULTS["python"]),
        "seed": _s(args, "seed", DEFAULTS["seed"]),
        "wait_mount": _s(args, "wait_mount", DEFAULTS["wait_mount"]),
        "log_file": _s(args, "log_file", DEFAULTS["log_file"]),
    }
    enabled = _s(args, "enabled", "0")

    # Normalise trailing slashes so the process match in init.d and here agree.
    for key in ("app_dir", "data_dir"):
        if cfg[key] != "/":
            cfg[key] = cfg[key].rstrip("/")

    # ---- validation -------------------------------------------------------
    if not cfg["host"] or len(cfg["host"]) > 255 or not re.match(r"^[A-Za-z0-9.:\-_\[\]]+$", cfg["host"]):
        return {"ok": False, "message": "监听地址格式不正确（例如 0.0.0.0、127.0.0.1 或路由器 LAN IP）"}
    if not re.match(r"^[0-9]+$", cfg["port"]) or not (1 <= int(cfg["port"]) <= 65535):
        return {"ok": False, "message": "端口必须是 1–65535 的整数"}
    if not re.match(r"^[0-9]+$", cfg["wait_mount"]) or not (0 <= int(cfg["wait_mount"]) <= 300):
        return {"ok": False, "message": "挂载等待必须是 0–300 的整数（秒）"}
    for key, label in (
        ("app_dir", "项目目录"),
        ("data_dir", "数据目录"),
        ("log_file", "日志文件"),
    ):
        if not _valid_abs_path(cfg[key]):
            return {"ok": False, "message": "%s 必须是以 / 开头的绝对路径" % label}
    if not _valid_abs_path(cfg["python"]):
        return {"ok": False, "message": "Python 解释器必须是以 / 开头的绝对路径"}
    if not os.path.isfile(cfg["python"]) or not os.access(cfg["python"], os.X_OK):
        return {"ok": False, "message": "Python 解释器不存在或不可执行：%s" % cfg["python"]}
    server_py = os.path.join(cfg["app_dir"], "app", "server.py")
    if not os.path.isfile(server_py):
        return {"ok": False, "message": "项目目录不正确：未找到 %s" % server_py}
    if os.path.exists(cfg["data_dir"]) and not os.path.isdir(cfg["data_dir"]):
        return {"ok": False, "message": "数据目录路径已被一个文件占用：%s" % cfg["data_dir"]}
    if cfg["seed"] not in ("0", "1"):
        return {"ok": False, "message": "seed 参数只能是 0 或 1"}
    if enabled not in ("0", "1"):
        return {"ok": False, "message": "enabled 参数只能是 0 或 1"}

    # ---- write UCI --------------------------------------------------------
    if _run(["uci", "-q", "get", "%s.main" % UCI_CONFIG], timeout=5) is None:
        return {"ok": False, "message": "找不到 uci 命令"}
    if _run(["uci", "-q", "get", "%s.main" % UCI_CONFIG], timeout=5).returncode != 0:
        res = _run(["uci", "set", "%s.main=%s" % (UCI_CONFIG, UCI_CONFIG)], timeout=5)
        if res is None or res.returncode != 0:
            return {"ok": False, "message": "写入 UCI 配置失败：%s" % ((res.stderr if res else "") or "unknown error")}
    for key, value in cfg.items():
        res = _run(["uci", "set", "%s.main.%s=%s" % (UCI_CONFIG, key, value)], timeout=5)
        if res is None or res.returncode != 0:
            return {
                "ok": False,
                "message": "写入 UCI 配置失败（%s）：%s" % (key, (res.stderr or "").strip() if res else "unknown error"),
            }
    res = _run(["uci", "commit", UCI_CONFIG], timeout=10)
    if res is None or res.returncode != 0:
        return {"ok": False, "message": "提交 UCI 配置失败：%s" % ((res.stderr or "").strip() if res else "unknown error")}

    # ---- autostart --------------------------------------------------------
    svc = _run([SERVICE, "enable" if enabled == "1" else "disable"], timeout=20)
    if svc is None or svc.returncode != 0:
        return {"ok": False, "message": "配置已保存，但设置开机自启失败：%s" % ((svc.stderr or "").strip() if svc else "unknown error"), "config": cfg}

    # ---- (re)start service ------------------------------------------------
    restart = run_service("restart")
    if not restart.get("ok"):
        return {
            "ok": False,
            "message": "配置已保存，但启动服务失败：%s" % restart.get("message", ""),
            "config": cfg,
            "enabled": service_enabled(),
        }
    return {
        "ok": True,
        "message": "配置已保存，服务已重启",
        "config": cfg,
        "enabled": service_enabled(),
    }


def m_logs(args):
    cfg = load_config()
    path = cfg.get("log_file") or DEFAULTS["log_file"]
    raw_lines = _s(args, "lines", "200")
    if not re.match(r"^[0-9]+$", raw_lines):
        raw_lines = "200"
    n = int(raw_lines)
    if n < 1:
        n = 200
    if n > 1000:
        n = 1000
    lines = []
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            lines = [line.rstrip("\r\n") for line in fh.readlines()[-n:]]
        return {"ok": True, "lines": lines, "file": path}
    except FileNotFoundError:
        return {"ok": True, "lines": [], "file": path}
    except OSError as exc:
        return {"ok": False, "lines": [], "file": path, "message": str(exc)}


def m_clear_logs(_args):
    cfg = load_config()
    path = cfg.get("log_file") or DEFAULTS["log_file"]
    try:
        if os.path.isfile(path):
            with open(path, "w", encoding="utf-8"):
                pass
        return {"ok": True}
    except OSError as exc:
        return {"ok": False, "message": str(exc)}


def _parse_payload(args):
    payload = args.get("payload")
    if isinstance(payload, dict):
        return payload
    if isinstance(payload, str):
        try:
            parsed = json.loads(payload)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
    return None


def m_get_settings(_args):
    return api_call(load_config(), "GET", "/api/settings", timeout=8.0)


def m_put_settings(args):
    payload = _parse_payload(args)
    if payload is None:
        return {"error": {"code": "bad_request", "message": "设置内容不是有效的 JSON 对象"}}
    return api_call(load_config(), "PUT", "/api/settings", payload=payload, timeout=15.0)


def m_test_connection(args):
    payload = _parse_payload(args)
    if payload is None:
        return {"error": {"code": "bad_request", "message": "测试内容不是有效的 JSON 对象"}}
    return api_call(load_config(), "POST", "/api/settings/test", payload=payload, timeout=60.0)


DISPATCH = {
    "status": m_status,
    "start": m_start,
    "stop": m_stop,
    "restart": m_restart,
    "enable": m_enable,
    "disable": m_disable,
    "save_config": m_save_config,
    "logs": m_logs,
    "clear_logs": m_clear_logs,
    "get_settings": m_get_settings,
    "put_settings": m_put_settings,
    "test_connection": m_test_connection,
}


# ---------------------------------------------------------------------------
# entry point
# ---------------------------------------------------------------------------


def _emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=True))
    sys.stdout.flush()


def main(argv):
    if len(argv) >= 2 and argv[1] == "list":
        _emit(METHODS)
        return 0
    if len(argv) >= 3 and argv[1] == "call":
        method = argv[2]
        args = {}
        try:
            raw = sys.stdin.read()
            if raw and raw.strip():
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    args = parsed
        except Exception:
            args = {}
        fn = DISPATCH.get(method)
        if fn is None:
            _emit({"ok": False, "message": "未知方法：%s" % method})
            return 0
        try:
            result = fn(args)
        except Exception as exc:  # never let rpcd see a traceback on stdout
            result = {"ok": False, "message": "%s: %s" % (type(exc).__name__, exc)}
        _emit(result if isinstance(result, dict) else {"ok": False, "message": "内部错误：返回值不是对象"})
        return 0
    # Unknown invocation: still emit a valid list table so rpcd can register.
    _emit(METHODS)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
