"""知渊后端入口：HTTP API + 静态前端托管。

运行：python app/server.py [--host 127.0.0.1] [--port 18760] [--data-dir PATH] [--no-seed]
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import sys
import time
import traceback
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = APP_DIR.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from app.config import DEFAULT_HOST, DEFAULT_PORT  # noqa: E402
from app.parsers import ParseError, extension_of, normalize_filename  # noqa: E402
from app.rag import (  # noqa: E402
    MAX_FILE_BYTES,
    MAX_JSON_BODY,
    MAX_UPLOAD_BODY,
    ApiError,
    RagService,
    _bad,
    _validate_query_text,
    _validate_top_k,
    parse_multipart_files,
)

def _reconfigure_console() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):
            pass


def _send_access_log(method: str, path: str, status: int, elapsed_ms: float) -> None:
    try:
        sys.stdout.write(f"{method} {path} {status} {elapsed_ms:.1f}ms\n")
        sys.stdout.flush()
    except (OSError, ValueError):
        pass


_MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
}


def _guess_content_type(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    if ext in _MIME_TYPES:
        return _MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(path)
    if not guessed:
        return "application/octet-stream"
    if guessed.startswith("text/"):
        return guessed + "; charset=utf-8"
    return guessed


_API_ROUTES = [
    (re.compile(r"^/api/health$"), {"GET"}),
    (re.compile(r"^/api/kbs$"), {"GET", "POST"}),
    (re.compile(r"^/api/kbs/([^/]+)$"), {"PATCH", "DELETE"}),
    (re.compile(r"^/api/kbs/([^/]+)/documents$"), {"GET"}),
    (re.compile(r"^/api/kbs/([^/]+)/documents/text$"), {"POST"}),
    (re.compile(r"^/api/kbs/([^/]+)/documents/upload$"), {"POST"}),
    (re.compile(r"^/api/kbs/([^/]+)/reindex$"), {"POST"}),
    (re.compile(r"^/api/documents/([^/]+)$"), {"GET", "DELETE"}),
    (re.compile(r"^/api/documents/([^/]+)/chunks$"), {"GET"}),
    (re.compile(r"^/api/search$"), {"POST"}),
    (re.compile(r"^/api/chat$"), {"POST"}),
    (re.compile(r"^/api/settings$"), {"GET", "PUT"}),
    (re.compile(r"^/api/settings/test$"), {"POST"}),
]

_API_HANDLER_NAMES = {
    ("/api/health", "GET"): "_handle_health",
    ("/api/kbs", "GET"): "_handle_list_kbs",
    ("/api/kbs", "POST"): "_handle_create_kb",
    ("/api/kbs/{id}", "PATCH"): "_handle_update_kb",
    ("/api/kbs/{id}", "DELETE"): "_handle_delete_kb",
    ("/api/kbs/{id}/documents", "GET"): "_handle_list_documents",
    ("/api/kbs/{id}/documents/text", "POST"): "_handle_paste_text",
    ("/api/kbs/{id}/documents/upload", "POST"): "_handle_upload",
    ("/api/kbs/{id}/reindex", "POST"): "_handle_reindex",
    ("/api/documents/{id}", "GET"): "_handle_get_document",
    ("/api/documents/{id}", "DELETE"): "_handle_delete_document",
    ("/api/documents/{id}/chunks", "GET"): "_handle_get_chunks",
    ("/api/search", "POST"): "_handle_search",
    ("/api/chat", "POST"): "_handle_chat",
    ("/api/settings", "GET"): "_handle_get_settings",
    ("/api/settings", "PUT"): "_handle_put_settings",
    ("/api/settings/test", "POST"): "_handle_test_llm",
}


def _normalize_route_shape(pattern: re.Pattern[str]) -> str:
    """把路由正则转成 handler 查找表使用的形状键。"""
    text = pattern.pattern
    text = text.removeprefix("^").removesuffix("$")
    text = text.replace("([^/]+)", "{id}")
    return text.replace("\\", "")


_ROUTE_HANDLERS: list[tuple[re.Pattern[str], dict[str, str], set[str]]] = []
for _pattern, _methods in _API_ROUTES:
    _shape = _normalize_route_shape(_pattern)
    _handlers = {
        _method: _API_HANDLER_NAMES[(_shape, _method)] for _method in _methods
    }
    _ROUTE_HANDLERS.append((_pattern, _handlers, _methods))


class ZhiyuanHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, handler_class, service: RagService):
        self.service = service
        self.frontend_dir = service.config.frontend_dir
        super().__init__(server_address, handler_class)


class ZhiyuanHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ZHIYUAN/1.0"
    sys_version = ""

    # ------------------------------------------------------------------
    # 基础响应
    # ------------------------------------------------------------------

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def _begin_response(
        self,
        status: int,
        headers: dict[str, str],
    ) -> None:
        self._status_code = status
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def _send_json(
        self,
        status: int,
        payload: object,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": str(len(body)),
            "Cache-Control": "no-store",
        }
        if extra_headers:
            headers.update(extra_headers)
        self._begin_response(status, headers)
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        headers = {
            "Content-Type": content_type,
            "Content-Length": str(len(body)),
        }
        if extra_headers:
            headers.update(extra_headers)
        self._begin_response(status, headers)
        if self.command != "HEAD":
            self.wfile.write(body)

    def _method_not_allowed(self, allowed: set[str]) -> None:
        self._send_json(
            405,
            {"error": {"code": "method_not_allowed", "message": f"该接口不支持 {self.command} 方法"}},
            extra_headers={"Allow": ", ".join(sorted(allowed))},
        )

    # ------------------------------------------------------------------
    # 请求体解析
    # ------------------------------------------------------------------

    def _read_body(self, limit: int) -> bytes:
        transfer_encoding = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in transfer_encoding:
            raise _bad("不支持分块传输的请求体，请提供 Content-Length")
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise _bad("缺少 Content-Length 请求头")
        try:
            length = int(raw_length)
        except (TypeError, ValueError) as exc:
            raise _bad("Content-Length 格式不正确") from exc
        if length < 0:
            raise _bad("Content-Length 不能为负数")
        if length > limit:
            megabytes = limit // (1024 * 1024)
            raise ApiError(413, "payload_too_large", f"请求体不能超过 {megabytes} MB")
        if length == 0:
            return b""
        data = self.rfile.read(length)
        if len(data) != length:
            raise _bad("请求体读取不完整")
        return data

    def _read_json(self) -> dict:
        content_type = self.headers.get("Content-Type") or ""
        media_type = content_type.split(";", 1)[0].strip().lower()
        if media_type != "application/json" and not media_type.endswith("+json"):
            raise ApiError(
                415,
                "unsupported_media_type",
                "Content-Type 必须为 application/json",
            )
        raw = self._read_body(MAX_JSON_BODY)
        if not raw.strip():
            raise _bad("请求体不能为空")
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise _bad("请求体不是有效的 UTF-8 编码") from exc

        def reject_constant(value: str) -> None:
            raise ValueError(f"非法 JSON 常量：{value}")

        try:
            data = json.loads(text, parse_constant=reject_constant)
        except (ValueError, TypeError) as exc:
            raise _bad("请求体不是有效的 JSON") from exc
        if not isinstance(data, dict):
            raise _bad("请求体必须是 JSON 对象")
        return data

    # ------------------------------------------------------------------
    # 分发与访问日志
    # ------------------------------------------------------------------

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_OPTIONS(self) -> None:
        self._dispatch("OPTIONS")

    def _dispatch(self, method: str) -> None:
        started = time.perf_counter()
        self._status_code = 0
        try:
            self._route(method)
        except ApiError as exc:
            try:
                self._send_json(exc.status, exc.payload())
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
        except Exception:
            traceback.print_exc(file=sys.stderr)
            if self._status_code == 0:
                try:
                    self._send_json(
                        500,
                        {"error": {"code": "internal_error", "message": "服务器内部错误，请稍后重试"}},
                    )
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    self.close_connection = True
        finally:
            elapsed = (time.perf_counter() - started) * 1000.0
            safe_path = self.path.split("?", 1)[0]
            _send_access_log(method, safe_path, self._status_code or 0, elapsed)

    def _route(self, method: str) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        raw_path = parsed.path or "/"
        try:
            path = urllib.parse.unquote(raw_path, errors="replace")
        except Exception:
            path = raw_path
        if "\x00" in path:
            if path == "/api" or path.startswith("/api/"):
                raise _bad("请求路径包含非法字符")
            self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8")
            return
        if len(path) > 1:
            path = path.rstrip("/") or "/"
        if path == "/api" or path.startswith("/api/"):
            self._route_api(method, path)
        else:
            self._route_static(method, path)

    # ------------------------------------------------------------------
    # API 路由
    # ------------------------------------------------------------------

    def _route_api(self, method: str, path: str) -> None:
        for pattern, handlers, methods in _ROUTE_HANDLERS:
            match = pattern.match(path)
            if not match:
                continue
            if method not in methods:
                self._method_not_allowed(methods)
                return
            handler = getattr(self, handlers[method])
            handler(*match.groups())
            return
        raise ApiError(404, "not_found", "接口不存在")

    # ------------------------------------------------------------------
    # 静态前端
    # ------------------------------------------------------------------

    def _route_static(self, method: str, path: str) -> None:
        if method not in ("GET", "HEAD"):
            self._method_not_allowed({"GET", "HEAD"})
            return
        frontend_dir = os.path.realpath(str(self.server.frontend_dir))
        index_path = os.path.join(frontend_dir, "index.html")

        def send_index() -> None:
            if not os.path.isfile(index_path):
                self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8")
                return
            self._send_static_file(index_path, is_index=True)

        if path == "/":
            send_index()
            return
        relative = path.lstrip("/")
        relative_os = relative.replace("/", os.sep).replace("\\", os.sep)
        candidate = os.path.realpath(os.path.join(frontend_dir, relative_os))
        try:
            inside = os.path.commonpath([frontend_dir, candidate]) == frontend_dir
        except ValueError:
            inside = False
        if inside and os.path.isfile(candidate):
            self._send_static_file(candidate, is_index=False)
            return
        extension = os.path.splitext(path)[1]
        if not extension:
            # 无扩展名的未知路径：SPA 路由回落到 index.html
            send_index()
            return
        self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8")

    def _send_static_file(self, path: str, is_index: bool) -> None:
        try:
            data = Path(path).read_bytes()
        except OSError:
            self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8")
            return
        headers = {"Cache-Control": "no-cache"}
        self._send_bytes(200, data, _guess_content_type(path), headers)

    # ------------------------------------------------------------------
    # API handlers
    # ------------------------------------------------------------------

    def _handle_health(self) -> None:
        self._send_json(200, self.server.service.health())

    def _handle_list_kbs(self) -> None:
        self._send_json(200, self.server.service.list_kbs())

    def _handle_create_kb(self) -> None:
        data = self._read_json()
        self._send_json(201, self.server.service.create_kb(data))

    def _handle_update_kb(self, kb_id: str) -> None:
        data = self._read_json()
        self._send_json(200, self.server.service.update_kb(kb_id, data))

    def _handle_delete_kb(self, kb_id: str) -> None:
        self._send_json(200, self.server.service.delete_kb(kb_id))

    def _handle_list_documents(self, kb_id: str) -> None:
        self._send_json(200, self.server.service.list_documents(kb_id))

    def _handle_paste_text(self, kb_id: str) -> None:
        data = self._read_json()
        result = self.server.service.import_text(kb_id, data.get("title"), data.get("content"))
        self._send_json(201, result)

    def _handle_upload(self, kb_id: str) -> None:
        content_type = self.headers.get("Content-Type")
        media_type = (content_type or "").split(";", 1)[0].strip().lower()
        if media_type != "multipart/form-data":
            raise _bad("上传请求必须使用 multipart/form-data")
        self.server.service.ensure_kb_exists(kb_id)
        raw = self._read_body(MAX_UPLOAD_BODY)
        files = parse_multipart_files(content_type, raw)
        prepared: list[tuple[str, str, bytes]] = []
        for filename, data in files:
            display = normalize_filename(filename)
            if not display:
                display = "未命名" + extension_of(filename)
            if len(data) > MAX_FILE_BYTES:
                raise ApiError(
                    413,
                    "payload_too_large",
                    f"单个文件不能超过 20 MB：{display}",
                )
            prepared.append((filename, display, data))
        documents: list[dict] = []
        errors: list[dict[str, str]] = []
        for filename, display, data in prepared:
            try:
                document = self.server.service.import_bytes(kb_id, filename or display, data)
                documents.append(document)
            except ParseError as exc:
                errors.append({"filename": display, "message": exc.message})
            except ApiError as exc:
                if exc.status == 404:
                    raise
                errors.append({"filename": display, "message": exc.message})
            except Exception:
                traceback.print_exc(file=sys.stderr)
                errors.append({"filename": display, "message": "服务器处理该文件时出错"})
        if not documents:
            raise ApiError(
                422,
                "unprocessable",
                "所有文件均解析失败",
                details=errors,
            )
        self._send_json(201, {"documents": documents, "errors": errors})

    def _handle_reindex(self, kb_id: str) -> None:
        self._send_json(200, self.server.service.reindex_kb(kb_id))

    def _handle_get_document(self, doc_id: str) -> None:
        self._send_json(200, self.server.service.get_document(doc_id))

    def _handle_get_chunks(self, doc_id: str) -> None:
        self._send_json(200, self.server.service.get_document_chunks(doc_id))

    def _handle_delete_document(self, doc_id: str) -> None:
        self._send_json(200, self.server.service.delete_document(doc_id))

    def _handle_search(self) -> None:
        data = self._read_json()
        kb_id = data.get("kb_id")
        if not isinstance(kb_id, str) or not kb_id.strip():
            raise _bad("kb_id 不能为空")
        query = _validate_query_text(data.get("query"), "query")
        top_k = _validate_top_k(data.get("top_k"))
        result = self.server.service.search(kb_id, query, top_k)
        self._send_json(200, result)

    def _handle_chat(self) -> None:
        data = self._read_json()
        kb_id = data.get("kb_id")
        if not isinstance(kb_id, str) or not kb_id.strip():
            raise _bad("kb_id 不能为空")
        stream = data.get("stream", True)
        if not isinstance(stream, bool):
            raise _bad("stream 必须是布尔值")
        history = data.get("history") if "history" in data else None
        plan = self.server.service.prepare_chat(
            kb_id,
            data.get("question"),
            data.get("top_k"),
            history,
        )
        if not stream:
            self._send_json(200, self.server.service.chat_nonstream(plan))
            return
        self._send_sse(self.server.service.chat_events(plan))

    def _send_sse(self, events) -> None:
        self._status_code = 200
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            self.wfile.flush()
            for event, data in events:
                payload = (
                    f"event: {event}\n"
                    f"data: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n"
                )
                self.wfile.write(payload.encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True
        finally:
            close = getattr(events, "close", None)
            if callable(close):
                try:
                    close()
                except Exception:
                    pass

    def _handle_get_settings(self) -> None:
        self._send_json(200, self.server.service.get_settings())

    def _handle_put_settings(self) -> None:
        data = self._read_json()
        self._send_json(200, self.server.service.update_settings(data))

    def _handle_test_llm(self) -> None:
        data = self._read_json()
        self._send_json(200, self.server.service.test_llm_connection(data))


def create_server(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    data_dir: str | os.PathLike[str] | None = None,
    seed: bool = True,
    project_dir: str | os.PathLike[str] | None = None,
    env: dict[str, str] | None = None,
) -> ZhiyuanHTTPServer:
    service = RagService(project_dir=project_dir, data_dir=data_dir, seed=seed, env=env)
    return ZhiyuanHTTPServer((host, int(port)), ZhiyuanHandler, service)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="zhiyuan-server",
        description="知渊（ZHIYUAN）本地 RAG 知识库后端",
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("RAG_HOST") or DEFAULT_HOST,
        help=f"监听地址（默认 {DEFAULT_HOST}，可用 RAG_HOST 覆盖）",
    )
    port_default: int = DEFAULT_PORT
    env_port = os.environ.get("RAG_PORT")
    if env_port:
        try:
            port_default = int(env_port)
        except ValueError:
            print(f"[warn] 忽略无效的 RAG_PORT：{env_port}", file=sys.stderr)
    parser.add_argument(
        "--port",
        type=int,
        default=port_default,
        help=f"监听端口（默认 {DEFAULT_PORT}，可用 RAG_PORT 覆盖）",
    )
    env_data_dir = os.environ.get("RAG_DATA_DIR")
    default_data_dir = (
        str(Path(env_data_dir).expanduser().resolve())
        if env_data_dir
        else str(PROJECT_ROOT / "data")
    )
    parser.add_argument(
        "--data-dir",
        default=default_data_dir,
        help="运行时数据目录（默认 项目目录/data，可用 RAG_DATA_DIR 覆盖）",
    )
    parser.add_argument(
        "--no-seed",
        action="store_true",
        help="不导入示例 Markdown（也可设置 RAG_SEED=0）",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    _reconfigure_console()
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535:
        parser.error("端口必须在 0 到 65535 之间")
    env_seed = (os.environ.get("RAG_SEED") or "1").strip().lower()
    seed = (not args.no_seed) and env_seed not in ("0", "false", "no", "off")
    data_dir = Path(args.data_dir).expanduser().resolve()
    try:
        server = create_server(
            host=args.host,
            port=args.port,
            data_dir=data_dir,
            seed=seed,
        )
    except OSError as exc:
        print(f"启动失败：无法监听 {args.host}:{args.port}：{exc}", file=sys.stderr)
        return 1
    host, actual_port = server.server_address[:2]
    print(f"知渊后端已启动：http://{host}:{actual_port}", flush=True)
    print(f"数据目录：{server.service.data_dir}", flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        print("\n正在停止服务…", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
