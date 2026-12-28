"""路径、运行配置与设置的读写。

优先级：内置默认值 < 环境变量 < data/settings.json。
主机、端口、数据目录与是否写入示例种子属于启动参数，由 server.py 解析。
"""

from __future__ import annotations

import copy
import json
import os
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

APP_DIR = Path(__file__).resolve().parent
PROJECT_DIR = APP_DIR.parent

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18760
VERSION = "1.0.0"

HARD_DEFAULTS: dict[str, dict[str, Any]] = {
    "llm": {
        "base_url": "",
        "api_key": "",
        "model": "",
        "temperature": 0.2,
        "timeout_sec": 120,
    },
    "retrieval": {
        "top_k": 5,
        "chunk_size": 600,
        "chunk_overlap": 80,
        "min_score": 0.12,
    },
}

_ENV_LLM = {
    "base_url": "RAG_LLM_BASE_URL",
    "api_key": "RAG_LLM_API_KEY",
    "model": "RAG_LLM_MODEL",
}


def mask_api_key(api_key: str) -> str:
    """只暴露极短的前后缀，永不在接口里回传完整密钥。"""
    if not api_key:
        return ""
    if len(api_key) <= 7:
        return "***"
    return f"{api_key[:3]}***{api_key[-4:]}"


class ConfigManager:
    def __init__(
        self,
        project_dir: str | os.PathLike[str] | None = None,
        data_dir: str | os.PathLike[str] | None = None,
        env: dict[str, str] | None = None,
    ) -> None:
        self.project_dir = Path(project_dir).resolve() if project_dir else PROJECT_DIR
        if data_dir is None:
            data_dir = self.project_dir / "data"
        self.data_dir = Path(data_dir).expanduser().resolve()
        self.samples_dir = self.project_dir / "samples"
        self.frontend_dir = self.project_dir / "frontend"
        self.uploads_dir = self.data_dir / "uploads"
        self.db_path = self.data_dir / "kb.sqlite3"
        self.settings_path = self.data_dir / "settings.json"
        self._env = dict(os.environ if env is None else env)
        self._lock = threading.RLock()

    def ensure_dirs(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.uploads_dir.mkdir(parents=True, exist_ok=True)

    def _read_raw(self) -> dict[str, Any]:
        """读取 settings.json；文件缺失或损坏时退回空覆盖层。"""
        path = self.settings_path
        if not path.is_file():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError, UnicodeError) as exc:
            print(f"[warn] 读取设置文件失败，使用默认配置：{exc}", file=sys.stderr)
            return {}
        if not isinstance(data, dict):
            return {}
        raw: dict[str, Any] = {}
        for section in ("llm", "retrieval"):
            values = data.get(section)
            if isinstance(values, dict):
                raw[section] = {
                    key: value
                    for key, value in values.items()
                    if key in HARD_DEFAULTS[section]
                }
        return raw

    def _sanitize(self, raw: dict[str, Any], use_env: bool) -> dict[str, Any]:
        settings = copy.deepcopy(HARD_DEFAULTS)
        if use_env:
            for key, env_name in _ENV_LLM.items():
                if env_name in self._env:
                    settings["llm"][key] = self._env[env_name]
        for section in ("llm", "retrieval"):
            values = raw.get(section)
            if not isinstance(values, dict):
                continue
            for key, value in values.items():
                if key not in settings[section]:
                    continue
                if key in ("api_key", "base_url", "model"):
                    if isinstance(value, str):
                        settings[section][key] = value
                elif key in ("timeout_sec", "top_k", "chunk_size", "chunk_overlap"):
                    if isinstance(value, int) and not isinstance(value, bool):
                        settings[section][key] = value
                elif key in ("temperature", "min_score"):
                    if isinstance(value, (int, float)) and not isinstance(value, bool):
                        settings[section][key] = float(value)

        llm = settings["llm"]
        if not (isinstance(llm["temperature"], (int, float)) and 0 <= llm["temperature"] <= 2):
            llm["temperature"] = HARD_DEFAULTS["llm"]["temperature"]
        if not (
            isinstance(llm["timeout_sec"], int)
            and not isinstance(llm["timeout_sec"], bool)
            and 1 <= llm["timeout_sec"] <= 3600
        ):
            llm["timeout_sec"] = HARD_DEFAULTS["llm"]["timeout_sec"]

        retrieval = settings["retrieval"]
        defaults = HARD_DEFAULTS["retrieval"]
        if not (isinstance(retrieval["top_k"], int) and 1 <= retrieval["top_k"] <= 10):
            retrieval["top_k"] = defaults["top_k"]
        if not (isinstance(retrieval["chunk_size"], int) and 200 <= retrieval["chunk_size"] <= 2000):
            retrieval["chunk_size"] = defaults["chunk_size"]
        if not (
            isinstance(retrieval["chunk_overlap"], int)
            and 0 <= retrieval["chunk_overlap"] <= 500
            and retrieval["chunk_overlap"] < retrieval["chunk_size"]
        ):
            retrieval["chunk_overlap"] = defaults["chunk_overlap"]
        if not (isinstance(retrieval["min_score"], (int, float)) and 0 <= retrieval["min_score"] <= 1):
            retrieval["min_score"] = defaults["min_score"]
        return settings

    def effective(self) -> dict[str, Any]:
        """默认值 + 环境变量 + settings.json 的完整生效配置（含密钥）。"""
        with self._lock:
            return self._sanitize(self._read_raw(), True)

    def persisted(self) -> dict[str, Any]:
        """默认值 + settings.json，不叠加环境变量；用于保存时校验交叉字段。"""
        with self._lock:
            return self._sanitize(self._read_raw(), False)

    def raw_settings(self) -> dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self._read_raw())

    def public(self) -> dict[str, Any]:
        effective = self.effective()
        key = effective["llm"].pop("api_key", "")
        effective["llm"]["api_key_set"] = bool(key)
        effective["llm"]["api_key_masked"] = mask_api_key(key)
        return effective

    def apply_raw_patch(self, patch: dict[str, Any]) -> None:
        """把局部补丁合并进 settings.json（原子替换）。"""
        with self._lock:
            raw = self._read_raw()
            for section in ("llm", "retrieval"):
                values = patch.get(section)
                if isinstance(values, dict) and values:
                    raw.setdefault(section, {}).update(copy.deepcopy(values))
            self.ensure_dirs()
            fd, tmp_name = tempfile.mkstemp(
                prefix="settings.", suffix=".tmp", dir=str(self.data_dir)
            )
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump(raw, handle, ensure_ascii=False, indent=2)
                    handle.write("\n")
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_name, self.settings_path)
            except Exception:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                raise
