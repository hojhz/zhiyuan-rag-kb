"""极简 OpenAI 兼容客户端（urllib，纯标准库，支持 SSE 流式与连接测试）。"""

from __future__ import annotations

import http.client
import json
import re
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Iterable, Iterator

_MAX_JSON_RESPONSE = 16 * 1024 * 1024
_MAX_ERROR_BODY = 65536


class LLMError(Exception):
    """可直接展示给用户的大模型调用错误（已脱敏）。"""


def _redact(text: str, api_key: str) -> str:
    if api_key:
        text = text.replace(api_key, "***")
    return text


def _api_root(base_url: str) -> str:
    root = base_url.strip().rstrip("/")
    suffix = "/chat/completions"
    if root.endswith(suffix):
        root = root[: -len(suffix)].rstrip("/")
    return root


def _models_url(base_url: str) -> str:
    return _api_root(base_url) + "/models"


def _chat_url(base_url: str) -> str:
    root = base_url.strip().rstrip("/")
    if root.endswith("/chat/completions"):
        return root
    return root + "/chat/completions"


def _require_base_url(base_url: str) -> str:
    value = (base_url or "").strip()
    if not value:
        raise LLMError("请先配置大模型 Base URL")
    parts = urllib.parse.urlsplit(value)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise LLMError("LLM Base URL 必须是有效的 http:// 或 https:// 地址")
    if parts.query or parts.fragment:
        raise LLMError("LLM Base URL 不应包含查询参数或片段")
    return value


def _is_loopback(url: str) -> bool:
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    return host in ("localhost", "::1") or host.startswith("127.")


def _open(request: urllib.request.Request, timeout: float):
    # 本地回环服务直接连接，避免系统代理干扰 Ollama 或测试假服务。
    if _is_loopback(request.full_url):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    else:
        opener = urllib.request.build_opener()
    return opener.open(request, timeout=timeout)


def _extract_error_message(body: bytes) -> str:
    if not body:
        return ""
    text = body.decode("utf-8", errors="replace").strip()
    message = ""
    try:
        payload = json.loads(text)
    except ValueError:
        payload = None
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            message = str(error.get("message") or error.get("code") or "")
        elif isinstance(error, str):
            message = error
        elif payload.get("message") is not None:
            message = str(payload.get("message"))
        elif payload.get("detail") is not None:
            message = str(payload.get("detail"))
    if not message:
        message = re.sub(r"<[^>]+>", " ", text)
    message = re.sub(r"\s+", " ", message).strip()
    return message[:300]


def _friendly_http_error(status: int, detail: str, api_key: str) -> str:
    prefixes = {
        400: "模型服务拒绝了请求（HTTP 400）",
        401: "模型服务认证失败（HTTP 401），请检查 API Key",
        403: "模型服务拒绝访问（HTTP 403），请检查 API Key 权限或账户额度",
        404: "模型服务接口或模型不存在（HTTP 404），请检查 Base URL 与模型名称",
        405: "模型服务不支持该请求方式（HTTP 405）",
        408: "模型服务请求超时（HTTP 408）",
        429: "模型服务请求过于频繁或额度不足（HTTP 429），请稍后重试",
    }
    base = prefixes.get(status, f"模型服务返回错误（HTTP {status}）")
    message = f"{base}：{detail}" if detail else base
    return _redact(message[:500], api_key)


def _network_message(exc: BaseException, timeout: float, api_key: str) -> str:
    reason = getattr(exc, "reason", None)
    if isinstance(exc, (socket.timeout, TimeoutError)) or isinstance(reason, (socket.timeout, TimeoutError)):
        return f"模型服务响应超时（{timeout:g} 秒），请检查网络或服务状态"
    detail = str(reason or exc or exc.__class__.__name__)
    detail = re.sub(r"\s+", " ", detail).strip()[:300]
    return _redact(f"无法连接模型服务：{detail}", api_key)


def _extract_model_names(payload: Any) -> list[str] | None:
    if isinstance(payload, list):
        items = payload
    elif isinstance(payload, dict):
        items = payload.get("data")
        if not isinstance(items, list):
            items = payload.get("models")
        if not isinstance(items, list):
            return None
    else:
        return None
    names: list[str] = []
    for item in items:
        if isinstance(item, str):
            name = item
        elif isinstance(item, dict):
            raw_name = item.get("id") or item.get("name") or item.get("model")
            name = raw_name if isinstance(raw_name, str) else ""
        else:
            continue
        if name and name not in names:
            names.append(name)
        if len(names) >= 50:
            break
    return names


class LLMClient:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        temperature: float = 0.2,
        timeout_sec: float = 120,
    ) -> None:
        self.base_url = (base_url or "").strip()
        self.api_key = (api_key or "").strip()
        self.model = (model or "").strip()
        self.temperature = float(temperature)
        self.timeout_sec = float(timeout_sec)

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key and self.model)

    def _headers(self, accept: str = "application/json") -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
            "Accept": accept,
            "User-Agent": "ZHIYUAN-RAG/1.0",
        }

    def _http_error(self, exc: urllib.error.HTTPError) -> LLMError:
        try:
            body = exc.read(_MAX_ERROR_BODY)
        except Exception:
            body = b""
        detail = _extract_error_message(body)
        return LLMError(_friendly_http_error(exc.code, detail, self.api_key))

    def _parse_sse_line(self, line: str) -> tuple[str, str | None]:
        """返回 ('delta', text) / ('done', None) / ('ignore', None)。"""
        stripped = line.strip()
        if not stripped or stripped.startswith(":"):
            return "ignore", None
        if not stripped.startswith("data:"):
            return "ignore", None
        payload = stripped[5:].strip()
        if not payload:
            return "ignore", None
        if payload == "[DONE]":
            return "done", None
        try:
            event = json.loads(payload)
        except ValueError as exc:
            raise LLMError("模型服务返回了无法解析的流式数据") from exc
        if not isinstance(event, dict):
            return "ignore", None
        if event.get("error"):
            error = event.get("error")
            if isinstance(error, dict):
                detail = str(error.get("message") or error.get("code") or "未知错误")
            else:
                detail = str(error)
            detail = re.sub(r"\s+", " ", detail).strip()[:300]
            raise LLMError(_redact(f"模型服务返回错误：{detail}", self.api_key))
        choices = event.get("choices")
        if not isinstance(choices, list) or not choices:
            return "ignore", None
        choice = choices[0]
        if not isinstance(choice, dict):
            return "ignore", None
        delta = choice.get("delta")
        content: Any = None
        if isinstance(delta, dict):
            content = delta.get("content")
        if content is None:
            message = choice.get("message")
            if isinstance(message, dict):
                content = message.get("content")
        if content is None and isinstance(choice.get("text"), str):
            content = choice.get("text")
        if isinstance(content, list):
            content = "".join(
                part.get("text", "")
                for part in content
                if isinstance(part, dict) and isinstance(part.get("text"), str)
            )
        if isinstance(content, str) and content:
            return "delta", content
        return "ignore", None

    def _iter_sse(self, lines: Iterable[str]) -> Iterator[str]:
        for line in lines:
            kind, content = self._parse_sse_line(line)
            if kind == "done":
                return
            if kind == "delta" and content:
                yield content

    def _iter_json_completion(self, text: str) -> Iterator[str]:
        try:
            payload = json.loads(text)
        except ValueError as exc:
            raise LLMError("模型服务返回了无法解析的响应") from exc
        if not isinstance(payload, dict):
            raise LLMError("模型服务返回了无法解析的响应")
        if payload.get("error"):
            error = payload.get("error")
            if isinstance(error, dict):
                detail = str(error.get("message") or error.get("code") or "未知错误")
            else:
                detail = str(error)
            detail = re.sub(r"\s+", " ", detail).strip()[:300]
            raise LLMError(_redact(f"模型服务返回错误：{detail}", self.api_key))
        choices = payload.get("choices")
        if not isinstance(choices, list) or not choices:
            raise LLMError("模型服务未返回有效回答内容")
        choice = choices[0]
        if not isinstance(choice, dict):
            raise LLMError("模型服务未返回有效回答内容")
        content: Any = None
        message = choice.get("message")
        if isinstance(message, dict):
            content = message.get("content")
        if content is None and isinstance(choice.get("text"), str):
            content = choice.get("text")
        if isinstance(content, list):
            content = "".join(
                part.get("text", "")
                for part in content
                if isinstance(part, dict) and isinstance(part.get("text"), str)
            )
        if isinstance(content, str) and content:
            yield content
        else:
            raise LLMError("模型服务未返回有效回答内容")

    def chat_stream(
        self,
        messages: list[dict[str, str]],
        temperature: float | None = None,
        timeout: float | None = None,
    ) -> Iterator[str]:
        """逐块产出模型回答文本；服务端忽略 stream 直接回 JSON 时也能兼容。"""
        if not self.configured:
            raise LLMError("尚未完整配置大模型（需要 Base URL、API Key 与模型名称）")
        base_url = _require_base_url(self.base_url)
        socket_timeout = float(self.timeout_sec if timeout is None else timeout)
        body = {
            "model": self.model,
            "messages": messages,
            "temperature": self.temperature if temperature is None else float(temperature),
            "stream": True,
        }
        request = urllib.request.Request(
            _chat_url(base_url),
            data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers=self._headers("text/event-stream"),
            method="POST",
        )
        try:
            response = _open(request, socket_timeout)
        except urllib.error.HTTPError as exc:
            raise self._http_error(exc) from exc
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException) as exc:
            raise LLMError(_network_message(exc, socket_timeout, self.api_key)) from exc

        produced = False
        with response:
            content_type = (response.headers.get("Content-Type") or "").lower()
            try:
                if "text/event-stream" in content_type:
                    lines = (
                        raw.decode("utf-8", errors="replace").rstrip("\r\n")
                        for raw in response
                    )
                    for chunk in self._iter_sse(lines):
                        produced = True
                        yield chunk
                else:
                    raw = response.read(_MAX_JSON_RESPONSE + 1)
                    if len(raw) > _MAX_JSON_RESPONSE:
                        raise LLMError("模型服务响应过大，无法读取")
                    text = raw.decode("utf-8", errors="replace")
                    stripped = text.lstrip()
                    if stripped.startswith("data:") or "\ndata:" in text or "\r\ndata:" in text:
                        for chunk in self._iter_sse(text.splitlines()):
                            produced = True
                            yield chunk
                    else:
                        for chunk in self._iter_json_completion(text):
                            produced = True
                            yield chunk
            except LLMError:
                raise
            except (socket.timeout, TimeoutError, urllib.error.URLError, OSError, ssl.SSLError, http.client.HTTPException) as exc:
                raise LLMError(_network_message(exc, socket_timeout, self.api_key)) from exc
        if not produced:
            raise LLMError("模型服务未返回有效回答内容")

    def test_connection(self) -> dict[str, Any]:
        """始终返回结果字典，不向调用方抛异常。"""
        started = time.perf_counter()

        def elapsed() -> int:
            return max(0, int(round((time.perf_counter() - started) * 1000)))

        missing = []
        if not self.base_url:
            missing.append("Base URL")
        if not self.api_key:
            missing.append("API Key")
        if not self.model:
            missing.append("模型名称")
        if missing:
            return {
                "ok": False,
                "message": "配置不完整，请填写：" + "、".join(missing),
                "latency_ms": elapsed(),
            }
        try:
            base_url = _require_base_url(self.base_url)
        except LLMError as exc:
            return {"ok": False, "message": str(exc), "latency_ms": elapsed()}
        timeout = min(10.0, max(1.0, float(self.timeout_sec or 10)))
        models: list[str] | None = None
        fallback_reason = ""
        models_request = urllib.request.Request(
            _models_url(base_url),
            headers=self._headers(),
            method="GET",
        )
        try:
            with _open(models_request, timeout) as response:
                raw = response.read(2 * 1024 * 1024)
            try:
                payload = json.loads(raw.decode("utf-8", errors="replace"))
            except ValueError:
                fallback_reason = "模型列表结构无法识别"
            else:
                names = _extract_model_names(payload)
                if names:
                    models = names
                    return {
                        "ok": True,
                        "message": f"连接成功，发现 {len(names)} 个可用模型",
                        "latency_ms": elapsed(),
                        "models": names,
                    }
                fallback_reason = (
                    "模型列表为空" if names == [] else "模型列表结构无法识别"
                )
        except urllib.error.HTTPError as exc:
            try:
                error_body = exc.read(_MAX_ERROR_BODY)
            except Exception:
                error_body = b""
            detail = _extract_error_message(error_body)
            if exc.code in (401, 403, 429):
                return {
                    "ok": False,
                    "message": _friendly_http_error(exc.code, detail, self.api_key),
                    "latency_ms": elapsed(),
                }
            fallback_reason = _friendly_http_error(exc.code, detail, self.api_key)
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException) as exc:
            return {
                "ok": False,
                "message": _network_message(exc, timeout, self.api_key),
                "latency_ms": elapsed(),
            }
        except Exception as exc:  # 连接测试永远以 ok:false 返回
            return {
                "ok": False,
                "message": _redact(f"连接测试失败：{exc}", self.api_key)[:500],
                "latency_ms": elapsed(),
            }

        # /models 返回 404/405、结构不符或为空时，用最小非流式对话请求验证。
        payload = {
            "model": self.model,
            "messages": [{"role": "user", "content": "ping"}],
            "max_tokens": 1,
            "stream": False,
            "temperature": 0,
        }
        chat_request = urllib.request.Request(
            _chat_url(base_url),
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers=self._headers(),
            method="POST",
        )
        try:
            with _open(chat_request, timeout) as response:
                raw = response.read(2 * 1024 * 1024)
            obj = json.loads(raw.decode("utf-8", errors="replace"))
            if not isinstance(obj, dict):
                raise LLMError("模型服务返回结构无法识别")
            if obj.get("error"):
                error = obj.get("error")
                if isinstance(error, dict):
                    detail = str(error.get("message") or error.get("code") or "未知错误")
                else:
                    detail = str(error)
                detail = re.sub(r"\s+", " ", detail).strip()[:300]
                raise LLMError(_redact(f"模型服务返回错误：{detail}", self.api_key))
            if not isinstance(obj.get("choices"), list):
                raise LLMError("模型服务返回结构无法识别")
            result: dict[str, Any] = {
                "ok": True,
                "message": "连接成功（已通过对话接口验证）",
                "latency_ms": elapsed(),
            }
            if models:
                result["models"] = models
            return result
        except urllib.error.HTTPError as exc:
            try:
                error_body = exc.read(_MAX_ERROR_BODY)
            except Exception:
                error_body = b""
            detail = _extract_error_message(error_body)
            return {
                "ok": False,
                "message": _friendly_http_error(exc.code, detail, self.api_key),
                "latency_ms": elapsed(),
            }
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException) as exc:
            return {
                "ok": False,
                "message": _network_message(exc, timeout, self.api_key),
                "latency_ms": elapsed(),
            }
        except LLMError as exc:
            message = str(exc)
            if fallback_reason and "/models" in fallback_reason:
                message = f"{message}（/models 不可用：{fallback_reason}）"
            return {"ok": False, "message": message, "latency_ms": elapsed()}
        except Exception as exc:
            return {
                "ok": False,
                "message": _redact(f"连接测试失败：{exc}", self.api_key)[:500],
                "latency_ms": elapsed(),
            }
