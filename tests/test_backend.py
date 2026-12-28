#!/usr/bin/env python
"""知渊后端端到端测试（纯标准库，真实 HTTP 服务 + 临时数据目录）。

运行：python tests/test_backend.py
测试数据保留在 tests/_tmp/run_<pid>_<timestamp>/ 下，不删除。
"""

from __future__ import annotations

import http.client
import io
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import traceback
import uuid
import zipfile
import zlib
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from app.chunker import chunk_text  # noqa: E402
from app.parsers import (  # noqa: E402
    PDF_TEXT_ERROR,
    ParseError,
    UnsupportedTypeError,
    derive_title,
    parse_bytes,
)
from app.retriever import tokenize, tokenize_query  # noqa: E402
from app.server import create_server  # noqa: E402

_RUN_STAMP = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
TMP_ROOT = PROJECT_ROOT / "tests" / "_tmp" / f"run_{os.getpid()}_{_RUN_STAMP}"
TMP_ROOT.mkdir(parents=True, exist_ok=True)

_UNSET = object()


def ensure(condition, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def expect_status(resp: "Response", status: int, context: str = "") -> "Response":
    if resp.status != status:
        snippet = resp.raw[:500].decode("utf-8", errors="replace")
        raise AssertionError(f"{context}：期望 HTTP {status}，实际 {resp.status}，响应：{snippet}")
    return resp


def expect_error(resp: "Response", status: int, code: str, context: str = "") -> dict:
    expect_status(resp, status, context)
    payload = resp.json
    ensure("error" in payload and isinstance(payload["error"], dict), f"{context}：错误响应缺少 error 对象")
    ensure(payload["error"].get("code") == code, f"{context}：错误 code 期望 {code}，实际 {payload['error'].get('code')}")
    ensure(isinstance(payload["error"].get("message"), str) and payload["error"]["message"], f"{context}：错误 message 为空")
    return payload["error"]


def parse_sse(raw: bytes) -> list[tuple[str, dict]]:
    text = raw.decode("utf-8")
    events: list[tuple[str, dict]] = []
    for block in re.split(r"\r?\n\r?\n", text):
        if not block.strip():
            continue
        event_name: str | None = None
        data_lines: list[str] = []
        for line in block.splitlines():
            if line.startswith("event:"):
                event_name = line[len("event:") :].strip()
            elif line.startswith("data:"):
                data_lines.append(line[len("data:") :].lstrip())
        ensure(event_name is not None, f"SSE 块缺少 event 行：{block[:120]!r}")
        ensure(data_lines, f"SSE 事件 {event_name} 缺少 data 行")
        try:
            data = json.loads("\n".join(data_lines))
        except ValueError as exc:
            raise AssertionError(f"SSE 事件 {event_name} 的 data 不是合法 JSON：{data_lines!r}") from exc
        events.append((event_name, data))
    return events


class Response:
    def __init__(self, status: int, headers: dict[str, str], raw: bytes) -> None:
        self.status = status
        self.headers = headers
        self.raw = raw

    @property
    def json(self) -> dict:
        return json.loads(self.raw.decode("utf-8"))

    @property
    def text(self) -> str:
        return self.raw.decode("utf-8", errors="replace")


class Backend:
    def __init__(
        self,
        name: str,
        seed: bool = True,
        data_dir: str | os.PathLike[str] | None = None,
        project_dir: str | os.PathLike[str] | None = None,
        env: dict[str, str] | None = None,
    ) -> None:
        self.name = name
        self.case_dir = TMP_ROOT / "cases" / name
        self.case_dir.mkdir(parents=True, exist_ok=True)
        self.data_dir = Path(data_dir) if data_dir is not None else self.case_dir / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.server = create_server(
            "127.0.0.1",
            0,
            data_dir=self.data_dir,
            seed=seed,
            project_dir=project_dir,
            env=env,
        )
        self.host, self.port = self.server.server_address[:2]
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )
        self.thread.start()
        self.stopped = False

    def stop(self) -> None:
        if self.stopped:
            return
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)
        self.stopped = True

    def request(
        self,
        method: str,
        path: str,
        body: bytes | str | None = None,
        headers: dict[str, str] | None = None,
        timeout: float = 30,
    ) -> Response:
        conn = http.client.HTTPConnection(self.host, self.port, timeout=timeout)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            raw = response.read()
            header_map = {key.lower(): value for key, value in response.getheaders()}
            return Response(response.status, header_map, raw)
        finally:
            conn.close()

    def json(
        self,
        method: str,
        path: str,
        body: object = _UNSET,
        headers: dict[str, str] | None = None,
    ) -> Response:
        actual_headers = dict(headers or {})
        raw: bytes | None = None
        if body is not _UNSET:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            actual_headers.setdefault("Content-Type", "application/json")
        return self.request(method, path, body=raw, headers=actual_headers)

    def upload(self, kb_id: str, files: list[tuple[str, bytes]], fields: dict[str, str] | None = None) -> Response:
        content_type, body = make_multipart(files, fields)
        return self.request(
            "POST",
            f"/api/kbs/{kb_id}/documents/upload",
            body=body,
            headers={"Content-Type": content_type},
            timeout=60,
        )


def raw_http(port: int, request_bytes: bytes, timeout: float = 10) -> Response:
    with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
        sock.sendall(request_bytes)
        sock.settimeout(timeout)
        chunks: list[bytes] = []
        while True:
            data = sock.recv(65536)
            if not data:
                break
            chunks.append(data)
    raw = b"".join(chunks)
    head, _, body = raw.partition(b"\r\n\r\n")
    first_line = head.split(b"\r\n", 1)[0].decode("latin-1")
    parts = first_line.split(" ")
    status = int(parts[1]) if len(parts) >= 2 else 0
    return Response(status, {}, body)


class _FakeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class FakeLLM:
    """本地假 OpenAI 兼容服务：/v1/models 与 /v1/chat/completions。"""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.models_mode = "ok"  # ok | 404 | 401 | 429 | bad | empty
        self.chat_mode = "sse"  # sse | json | http500 | http401 | http429 | sse_error | sse_empty
        self.models_calls = 0
        self.chat_calls = 0
        self.requests: list[dict] = []
        self.last_auth = ""
        self.models_queries: list[str] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def _send_json(self, status: int, payload: dict) -> None:
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
                self.wfile.flush()
                self.close_connection = True

            def do_GET(self) -> None:
                path = urlsplit(self.path).path
                if path != "/v1/models":
                    self._send_json(404, {"error": {"message": "not found"}})
                    return
                with outer.lock:
                    outer.models_calls += 1
                    outer.models_queries.append(self.path)
                    outer.last_auth = self.headers.get("Authorization", "")
                    mode = outer.models_mode
                if mode == "ok":
                    self._send_json(
                        200,
                        {"object": "list", "data": [{"id": "fake-model"}, {"id": "fake-other"}]},
                    )
                elif mode == "404":
                    self._send_json(404, {"error": {"message": "/models is not implemented"}})
                elif mode == "401":
                    self._send_json(401, {"error": {"message": "invalid test key"}})
                elif mode == "429":
                    self._send_json(429, {"error": {"message": "rate limit exceeded"}})
                elif mode == "empty":
                    self._send_json(200, {"object": "list", "data": []})
                else:
                    self._send_json(200, {"unexpected": True})

            def do_POST(self) -> None:
                path = urlsplit(self.path).path
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length)
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = {}
                auth = self.headers.get("Authorization", "")
                with outer.lock:
                    outer.chat_calls += 1
                    outer.requests.append(body)
                    outer.last_auth = auth
                    mode = outer.chat_mode
                if path != "/v1/chat/completions":
                    self._send_json(404, {"error": {"message": "not found"}})
                    return
                if mode == "http500":
                    self._send_json(
                        500,
                        {"error": {"message": "模拟上游故障；收到的认证串=" + auth}},
                    )
                    return
                if mode == "http401":
                    self._send_json(401, {"error": {"message": "模拟上游认证失败"}})
                    return
                if mode == "http429":
                    self._send_json(429, {"error": {"message": "模拟上游限流"}})
                    return
                if not body.get("stream"):
                    self._send_json(
                        200,
                        {
                            "id": "chatcmpl-fake",
                            "choices": [
                                {
                                    "index": 0,
                                    "message": {"role": "assistant", "content": "pong"},
                                    "finish_reason": "stop",
                                }
                            ],
                        },
                    )
                    return
                if mode == "json":
                    self._send_json(
                        200,
                        {
                            "id": "chatcmpl-fake-json",
                            "choices": [
                                {
                                    "index": 0,
                                    "message": {"role": "assistant", "content": "兼容非流式响应 [1]。"},
                                    "finish_reason": "stop",
                                }
                            ],
                        },
                    )
                    return
                if mode not in ("sse", "sse_error", "sse_empty"):
                    self._send_json(500, {"error": {"message": "未知假服务模式"}})
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True

                def send_event(obj: dict) -> None:
                    line = "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"
                    self.wfile.write(line.encode("utf-8"))
                    self.wfile.flush()

                if mode == "sse":
                    for piece in ("根据参考资料，", "员工入职满一年后享有带薪年假 5 天 [1]。"):
                        send_event({"choices": [{"index": 0, "delta": {"content": piece}}]})
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                elif mode == "sse_error":
                    send_event({"choices": [{"index": 0, "delta": {"content": "部分回答 "}}]})
                    send_event({"error": {"message": "模拟上游中断"}})
                else:  # sse_empty
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()

        self.server = _FakeHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/v1"
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )
        self.thread.start()
        self.stopped = False

    def reset_calls(self) -> None:
        with self.lock:
            self.models_calls = 0
            self.chat_calls = 0
            self.requests = []
            self.last_auth = ""
            self.models_queries = []

    def stop(self) -> None:
        if self.stopped:
            return
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)
        self.stopped = True


# ---------------------------------------------------------------------------
# 测试输入生成
# ---------------------------------------------------------------------------

_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def write_fixture(case_name: str, filename: str, data: bytes) -> Path:
    directory = TMP_ROOT / "cases" / case_name / "fixtures"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / filename
    path.write_bytes(data)
    return path


def make_docx_bytes() -> bytes:
    def paragraph(text: str, style: str | None = None) -> str:
        ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
        return f'<w:p>{ppr}<w:r><w:t xml:space="preserve">{text}</w:t></w:r></w:p>'

    complex_paragraph = (
        "<w:p><w:r><w:t>欢迎使用项目手册</w:t><w:tab/><w:t>第一页</w:t>"
        "<w:br/><w:t>第二行</w:t></w:r></w:p>"
    )
    table = (
        "<w:tbl>"
        "<w:tr><w:tc>" + paragraph("参数") + "</w:tc><w:tc>" + paragraph("说明") + "</w:tc></w:tr>"
        "<w:tr><w:tc>" + paragraph("chunk_size") + "</w:tc><w:tc>" + paragraph("切块大小") + "</w:tc></w:tr>"
        "</w:tbl>"
    )
    body = "".join(
        [
            paragraph("项目手册", "Heading1"),
            complex_paragraph,
            paragraph("安装步骤", "标题2"),
            paragraph("运行安装命令即可完成部署，随后访问本地服务。"),
            table,
            paragraph("附录", "3"),
        ]
    )
    xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document xmlns:w="{_W_NS}"><w:body>{body}</w:body></w:document>'
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        "</Types>"
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        "</Relationships>"
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types)
        archive.writestr("_rels/.rels", rels)
        archive.writestr("word/document.xml", xml)
    return buffer.getvalue()


def make_pdf_bytes(lines: list[str], *, encrypted: bool = False) -> bytes:
    chars: list[str] = []
    cmap_entries: list[str] = []
    hex_lines: list[str] = []
    for line in lines:
        codes: list[str] = []
        for ch in line:
            if ch not in chars:
                chars.append(ch)
                cmap_entries.append(f"<{len(chars):04X}> <{ord(ch):04X}>")
            code = chars.index(ch) + 1
            codes.append(f"{code:04X}")
        hex_lines.append("".join(codes))
    operators = ["BT", "/F1 12 Tf", "72 720 Td"]
    for index, hex_line in enumerate(hex_lines):
        if index:
            operators.append("0 -20 Td")
        operators.append(f"<{hex_line}> Tj")
    operators.append("ET")
    content = zlib.compress(" ".join(operators).encode("ascii"))
    cmap = (
        "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n"
        "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n"
        f"{len(cmap_entries)} beginbfchar\n"
        + "\n".join(cmap_entries)
        + "\nendbfchar\nendcmap\nend\nend\n"
    ).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type0 /BaseFont /TestFont /Encoding /Identity-H /ToUnicode 6 0 R >>",
        b"<< /Length " + str(len(content)).encode() + b" /Filter /FlateDecode >>\nstream\n" + content + b"\nendstream",
        b"<< /Length " + str(len(cmap)).encode() + b" >>\nstream\n" + cmap + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    for index, obj in enumerate(objects, start=1):
        out += f"{index} 0 obj\n".encode("ascii") + obj + b"\nendobj\n"
    trailer_extra = b" /Encrypt 7 0 R" if encrypted else b""
    out += b"trailer\n<< /Size 8 /Root 1 0 R" + trailer_extra + b" >>\nstartxref\n0\n%%EOF\n"
    return bytes(out)


def make_html_bytes() -> bytes:
    html = (
        "<!doctype html><html><head><title>安全手册</title>"
        "<script>alert('xss');</script><style>body{color:red}</style></head><body>"
        "<h1>安全手册</h1><p>只有正文 &amp; 内容<br>第二行</p>"
        "<ul><li>第一条</li><li>第二条</li></ul>"
        "<table><tr><td>A</td><td>B</td></tr></table>"
        "<svg><text>SVG秘密</text></svg>"
        "<noscript>NOSCRIPT秘密</noscript></body></html>"
    )
    return html.encode("utf-8")


def make_simple_content_pdf(content: bytes) -> bytes:
    """使用标准 Type1 字体与 Flate 内容流的最小 PDF（无需 ToUnicode，测试文本操作符）。"""
    compressed = zlib.compress(content)
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length "
        + str(len(compressed)).encode("ascii")
        + b" /Filter /FlateDecode >>\nstream\n"
        + compressed
        + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    for index, obj in enumerate(objects, start=1):
        out += f"{index} 0 obj\n".encode("ascii") + obj + b"\nendobj\n"
    out += b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n"
    return bytes(out)


_MIME_BY_EXT = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".html": "text/html",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pdf": "application/pdf",
    ".exe": "application/octet-stream",
}


def make_multipart(
    files: list[tuple[str, bytes]],
    fields: dict[str, str] | None = None,
    boundary: str | None = None,
) -> tuple[str, bytes]:
    boundary = boundary or ("----ZhiyuanBoundary" + uuid.uuid4().hex)
    chunks: list[bytes] = []
    for name, value in (fields or {}).items():
        chunks.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
                f"{value}\r\n"
            ).encode("utf-8")
        )
    for filename, data in files:
        ext = os.path.splitext(filename)[1].lower()
        content_type = _MIME_BY_EXT.get(ext, "application/octet-stream")
        chunks.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
                f"Content-Type: {content_type}\r\n\r\n"
            ).encode("utf-8")
            + data
            + b"\r\n"
        )
    chunks.append(f"--{boundary}--\r\n".encode("ascii"))
    return f"multipart/form-data; boundary={boundary}", b"".join(chunks)


def create_kb(backend: Backend, name: str, description: str = "") -> str:
    response = backend.json("POST", "/api/kbs", {"name": name, "description": description})
    expect_status(response, 201, f"创建知识库 {name}")
    return response.json["kb"]["id"]


def search_query(backend: Backend, kb_id: str, query: str, top_k: object = _UNSET) -> dict:
    payload: dict[str, object] = {"kb_id": kb_id, "query": query}
    if top_k is not _UNSET:
        payload["top_k"] = top_k
    response = backend.json("POST", "/api/search", payload)
    expect_status(response, 200, f"检索 {query}")
    return response.json


def db_connect(data_dir: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(Path(data_dir) / "kb.sqlite3"))
    conn.row_factory = sqlite3.Row
    return conn


# ---------------------------------------------------------------------------
# 1. 健康检查、种子与统计
# ---------------------------------------------------------------------------


def test_health_seed_and_no_seed() -> None:
    backend = Backend("health_seed", seed=True)
    backend2 = None
    try:
        health = expect_status(backend.json("GET", "/api/health"), 200, "health").json
        ensure(health["status"] == "ok", f"health.status 异常：{health}")
        ensure(health["version"] == "1.0.0", f"version 异常：{health}")
        ensure(health["mode"] == "extractive", f"未配置模型时 mode 应为 extractive：{health}")
        ensure(health["model"] is None, "未配置模型时 model 应为 null")
        ensure(health["llm_configured"] is False, "默认 llm_configured 应为 false")

        kbs = expect_status(backend.json("GET", "/api/kbs"), 200, "kbs").json["items"]
        ensure(len(kbs) == 1, f"首次启动应只有一个默认库，实际 {len(kbs)}")
        default = kbs[0]
        ensure(default["id"] == "kb_default" and default["name"] == "默认知识库", "默认库 id/name 不正确")
        ensure(default["description"] == "开箱即用的示例知识库，可自由增删", "默认库 description 不正确")
        ensure(default["doc_count"] == 3, f"默认库种子文档数应为 3，实际 {default['doc_count']}")
        ensure(default["chunk_count"] > 0, "默认库 chunk_count 应大于 0")
        ensure(re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", default["created_at"]), "created_at 应为 ISO8601 UTC")
        ensure(set(default) == {"id", "name", "description", "doc_count", "chunk_count", "created_at", "updated_at"}, "kb 字段集合不符")

        docs = expect_status(
            backend.json("GET", "/api/kbs/kb_default/documents"), 200, "默认库文档"
        ).json["items"]
        ensure(len(docs) == 3, f"默认库文档数应为 3，实际 {len(docs)}")
        expected_titles = {"检索增强生成（RAG）技术白皮书", "企业知识库落地实践笔记", "知渊 RAG 知识库使用指南"}
        ensure({doc["title"] for doc in docs} == expected_titles, f"种子标题不符：{[d['title'] for d in docs]}")
        sample_files = {path.name for path in (PROJECT_ROOT / "samples").glob("*.md")}
        ensure({doc["filename"] for doc in docs} == sample_files, "种子 filename 不符合 samples/*.md")
        for doc in docs:
            ensure(doc["kb_id"] == "kb_default", "种子文档 kb_id 应为 kb_default")
            ensure(doc["source_type"] == "md", f"种子 source_type 应为 md：{doc}")
            ensure(doc["status"] == "ready" and doc["error"] is None, "种子 status/error 不正确")
            ensure(doc["chunk_count"] >= 1 and doc["char_count"] > 0, "种子统计字段异常")
            ensure(doc["size_bytes"] == (PROJECT_ROOT / "samples" / doc["filename"]).stat().st_size, "种子 size_bytes 应为文件字节数")
            ensure("content" not in doc, "文档列表不应返回 content")
            ensure(set(doc) == {"id", "kb_id", "title", "filename", "source_type", "size_bytes", "char_count", "chunk_count", "status", "error", "created_at"}, "文档列表字段集合不符")
            ensure(doc["id"].startswith("doc_") and len(doc["id"]) == 16, "文档 id 格式应为 doc_+12hex")
        ensure(sum(doc["chunk_count"] for doc in docs) == default["chunk_count"], "默认库 chunk_count 应等于文档 chunk_count 之和")

        # data/uploads 中应有种子原件副本
        for doc in docs:
            ensure((backend.data_dir / "uploads" / f"{doc['id']}.md").is_file(), "种子原件未保存到 uploads")

        # 空库不写入种子；重启已有空库也不应再次自动写种子（只在 kbs 表为空时初始化）
        backend2 = Backend("health_noseed", seed=False)
        kbs2 = backend2.json("GET", "/api/kbs").json["items"]
        ensure(len(kbs2) == 1 and kbs2[0]["id"] == "kb_default", "--no-seed 仍应创建默认知识库")
        ensure(kbs2[0]["doc_count"] == 0 and kbs2[0]["chunk_count"] == 0, "--no-seed 不应有示例文档")
        empty_docs = backend2.json("GET", "/api/kbs/kb_default/documents").json["items"]
        ensure(empty_docs == [], "--no-seed 文档列表应为空")
        backend2.stop()
        backend2 = Backend(
            "health_noseed",
            seed=True,
            data_dir=TMP_ROOT / "cases" / "health_noseed" / "data",
        )
        restarted_kbs = backend2.json("GET", "/api/kbs").json["items"]
        ensure(restarted_kbs[0]["doc_count"] == 0, "已存在知识库时重启不应重新灌入种子")
    finally:
        backend.stop()
        if backend2 is not None:
            backend2.stop()


# ---------------------------------------------------------------------------
# 2. 知识库 CRUD
# ---------------------------------------------------------------------------


def test_kb_crud_and_validation() -> None:
    backend = Backend("kb_crud", seed=False)
    try:
        created = backend.json("POST", "/api/kbs", {"name": "  人事制度  ", "description": "  假期与考勤  "})
        expect_status(created, 201, "创建知识库")
        kb = created.json["kb"]
        ensure(kb["name"] == "人事制度" and kb["description"] == "假期与考勤", "创建应去掉首尾空格")
        ensure(kb["id"].startswith("kb_") and len(kb["id"]) == 15, "kb id 格式应为 kb_+12hex")
        ensure(kb["doc_count"] == 0 and kb["chunk_count"] == 0, "新知识库统计应为 0")
        kb_id = kb["id"]

        expect_error(backend.json("POST", "/api/kbs", {"name": " 人事制度 "}), 409, "conflict", "重名创建")
        for bad_name in ("", "   ", "x" * 61, None, 123):
            expect_error(backend.json("POST", "/api/kbs", {"name": bad_name}), 400, "bad_request", f"非法名称 {bad_name!r}")
        expect_error(backend.json("POST", "/api/kbs", {}), 400, "bad_request", "缺少 name")
        expect_error(backend.json("POST", "/api/kbs", {"name": "合法", "description": 5}), 400, "bad_request", "description 非字符串")
        boundary_name = "名" * 60
        boundary_kb = backend.json("POST", "/api/kbs", {"name": boundary_name})
        expect_status(boundary_kb, 201, "60 字名称应允许")

        listed = backend.json("GET", "/api/kbs").json["items"]
        ensure(listed[0]["id"] == "kb_default", "默认库应排在第一位")
        ensure([item["id"] for item in listed].count(kb_id) == 1, "列表应包含新建库")
        created_times = [item["created_at"] for item in listed]
        ensure(created_times == sorted(created_times), "知识库应按 created_at 升序")

        patched = backend.json("PATCH", f"/api/kbs/{kb_id}", {"name": " 人事制度2026 ", "description": "更新说明"})
        expect_status(patched, 200, "更新知识库")
        ensure(patched.json["kb"]["name"] == "人事制度2026" and patched.json["kb"]["description"] == "更新说明", "PATCH 结果不对")
        expect_error(backend.json("PATCH", f"/api/kbs/{kb_id}", {"name": "默认知识库"}), 409, "conflict", "PATCH 重名")
        only_desc = backend.json("PATCH", f"/api/kbs/{kb_id}", {"description": "只改简介"})
        expect_status(only_desc, 200, "只更新简介")
        ensure(only_desc.json["kb"]["name"] == "人事制度2026", "只更新简介不应改名称")
        expect_error(backend.json("PATCH", f"/api/kbs/{kb_id}", {"name": ""}), 400, "bad_request", "PATCH 空名称")
        expect_error(backend.json("PATCH", "/api/kbs/kb_missing", {"name": "x"}), 404, "not_found", "PATCH 不存在")

        expect_status(backend.json("DELETE", f"/api/kbs/{kb_id}"), 200, "删除知识库")
        expect_error(backend.json("GET", f"/api/kbs/{kb_id}/documents"), 404, "not_found", "删除后列出文档")
        expect_error(backend.json("DELETE", f"/api/kbs/{kb_id}"), 404, "not_found", "重复删除知识库")
        # 删除 boundary_kb 后只剩默认库；删除最后一个库应自动重建默认库并返回 fallback
        bid = boundary_kb.json["kb"]["id"]
        ensure(backend.json("DELETE", f"/api/kbs/{bid}").status == 200, "删除边界名称知识库")
        last = expect_status(backend.json("DELETE", "/api/kbs/kb_default"), 200, "删除最后一个库")
        ensure(last.json.get("ok") is True, "删除最后一个库应返回 ok:true")
        ensure(last.json.get("fallback_kb_id") == "kb_default", "删除最后一个库应返回 fallback_kb_id=kb_default")
        remaining = backend.json("GET", "/api/kbs").json["items"]
        ensure(len(remaining) == 1 and remaining[0]["id"] == "kb_default", "删除最后一个库后应只剩重建的默认库")
        ensure(remaining[0]["name"] == "默认知识库" and remaining[0]["description"] == "开箱即用的示例知识库，可自由增删", "重建默认库内容不正确")
        ensure(remaining[0]["doc_count"] == 0, "no-seed 模式下重建默认库不应灌种子")
    finally:
        backend.stop()


def test_chunker_unit() -> None:
    for size, overlap in [(199, 0), (2001, 0), (600, 501), (600, 600), (600, -1), (600, 80.5), (600.5, 0)]:
        try:
            chunk_text("一些内容", size, overlap)
        except ValueError:
            pass
        else:
            raise AssertionError(f"非法切块参数应报错：size={size!r}, overlap={overlap!r}")
    for empty in ("", "   \n\t "):
        try:
            chunk_text(empty)
        except ValueError:
            pass
        else:
            raise AssertionError("空文本应报错")

    para = "这是一段用于测试结构感知切块的文字，它包含多个句子以便在边界处切分。" * 8
    code = "```python\n# 代码块注释\nfor item in items:\n    print(item)\n\n    print('保留空白行')\n```"
    table = "| 参数 | 含义 |\n| --- | --- |\n| chunk_size | 目标长度 |\n| chunk_overlap | 重叠长度 |"
    text = (
        "# 顶层标题\n\n"
        "## 小节A\n\n"
        + para + "\n\n" + para + "\n\n" + para + "\n\n"
        + code + "\n\n" + table + "\n\n"
        "## 小节B\n\n短小的结尾段落。"
    )
    chunks = chunk_text(text, 300, 60)
    ensure(len(chunks) >= 3, f"应切出多个块，实际 {len(chunks)}")
    for index, item in enumerate(chunks):
        ensure(item["seq"] == index, "seq 应连续从 0 开始")
        ensure(isinstance(item["heading"], str) and not item["heading"].startswith("#"), "heading 应为不带 # 的纯文本路径")
        ensure(len(item["content"]) <= int(300 * 1.2), f"普通块不应超过 1.2×chunk_size：{len(item['content'])}")
        ensure(0 <= item["char_start"] < item["char_end"] <= len(text), "char_start/char_end 偏移越界")
        if index:
            ensure(item["char_start"] >= chunks[index - 1]["char_start"], "char_start 应非递减")
    ensure(chunks[0]["heading"] == "顶层标题 > 小节A", f"标题路径不符：{chunks[0]['heading']}")
    ensure(chunks[-1]["heading"] == "顶层标题 > 小节B", f"末块标题路径不符：{chunks[-1]['heading']}")
    ensure(any(code in item["content"] for item in chunks), "短代码块应保持完整（含围栏与空行）")
    ensure(any(table in item["content"] for item in chunks), "短表格应保持完整")
    a_chunks = [item for item in chunks if item["heading"] == "顶层标题 > 小节A"]
    overlap_found = False
    for left, right in zip(a_chunks, a_chunks[1:]):
        if left["content"][-20:] and left["content"][-20:] in right["content"]:
            overlap_found = True
    ensure(overlap_found, "同小节相邻块之间应保留可识别的后缀重叠")

    # 超长单句硬切，仍保证每块不超过 max_len（除单句原子块本身不超 max_len，这里硬切到 target）
    long_sentence = "超长句子没有标点" * 80 + "。"
    long_chunks = chunk_text("# 标题\n\n" + long_sentence, 200, 20)
    ensure(len(long_chunks) >= 2, "超长单句应被硬切")
    ensure(all(len(item["content"]) <= 240 for item in long_chunks), "超长单句硬切后每块应不超过 1.2×chunk_size")
    ensure(all(item["heading"] == "标题" for item in long_chunks), "硬切块应保留标题路径")
    # 只有标题的文本也不应返回空列表
    heading_only = chunk_text("# 只有标题", 600, 80)
    ensure(len(heading_only) == 1 and heading_only[0]["heading"] == "只有标题", "仅标题文本应生成一个块")


# ---------------------------------------------------------------------------
# 3. 粘贴导入、上传与多格式解析
# ---------------------------------------------------------------------------


def test_paste_import_and_invalid_inputs() -> None:
    backend = Backend("paste_import", seed=True)
    try:
        kb_id = create_kb(backend, "导入测试", "粘贴接口")
        content = (
            "# 测试笔记\n\n"
            "本文介绍量子咖啡机的日常维护，每月清洗冷凝器一次。\n\n"
            "## 安装说明\n\n"
            "安装前请确认电源为 220V，并保留足够的散热空间。\n\n"
            "```bash\npython app/server.py --port 18760\n\necho done\n```\n\n"
            "| 参数 | 建议值 |\n| --- | --- |\n| chunk_size | 600 |\n| chunk_overlap | 80 |\n\n"
            "## 报修流程\n\n拨打分机 8899 登记设备编号。"
        )
        created = backend.json(
            "POST",
            f"/api/kbs/{kb_id}/documents/text",
            {"title": "  测试笔记  ", "content": content, "source_type": "html"},
        )
        expect_status(created, 201, "粘贴导入")
        doc = created.json["document"]
        ensure(doc["title"] == "测试笔记", "paste title 应去首尾空格")
        ensure(doc["filename"] == "测试笔记.txt", "paste filename 应为 {title}.txt")
        ensure(doc["source_type"] == "paste", "paste source_type 应固定为 paste，忽略传入值")
        ensure(doc["status"] == "ready" and doc["error"] is None, "paste 状态应为 ready")
        ensure(doc["chunk_count"] >= 3, f"paste 应切出多个块，实际 {doc['chunk_count']}")
        ensure(doc["char_count"] > 0 and doc["size_bytes"] > 0, "paste 统计字段异常")
        doc_id = doc["id"]

        detail = expect_status(backend.json("GET", f"/api/documents/{doc_id}"), 200, "文档详情").json["document"]
        ensure(detail["content"].startswith("# 测试笔记"), "详情 content 应保留原文 Markdown 标题")
        ensure("```bash" in detail["content"] and "| chunk_size | 600 |" in detail["content"], "详情 content 应保留代码块和表格")
        chunk_resp = expect_status(backend.json("GET", f"/api/documents/{doc_id}/chunks"), 200, "文档分块")
        items = chunk_resp.json["items"]
        ensure(len(items) == doc["chunk_count"], "chunks 数量应等于文档 chunk_count")
        ensure([item["seq"] for item in items] == list(range(len(items))), "chunks 应按 seq 升序且连续")
        ensure(all(set(item) == {"id", "seq", "heading", "content", "char_start", "char_end"} for item in items), "chunks 字段集合不符")
        ensure(any("安装说明" in item["heading"] for item in items), "chunks 应包含安装说明小节路径")
        ensure(any("报修流程" in item["heading"] for item in items), "chunks 应包含报修流程小节路径")
        ensure(all(item["char_end"] >= item["char_start"] for item in items), "chunks 偏移应合法")

        docs = backend.json("GET", f"/api/kbs/{kb_id}/documents").json["items"]
        ensure(len(docs) == 1 and docs[0]["id"] == doc_id, "文档列表应包含新粘贴文档")
        kbs = backend.json("GET", "/api/kbs").json["items"]
        this_kb = next(item for item in kbs if item["id"] == kb_id)
        ensure(this_kb["doc_count"] == 1 and this_kb["chunk_count"] == doc["chunk_count"], "知识库统计应更新")

        hits = search_query(backend, kb_id, "量子咖啡机维护")["results"]
        ensure(hits and hits[0]["doc_id"] == doc_id and "量子咖啡机" in hits[0]["content"], "粘贴文档应可被检索")

        def paste(body: dict, label: str, status: int = 400, code: str = "bad_request") -> None:
            resp = backend.json("POST", f"/api/kbs/{kb_id}/documents/text", body)
            expect_error(resp, status, code, label)

        paste({"title": "", "content": "有效内容"}, "空标题")
        paste({"title": "   ", "content": "有效内容"}, "纯空白标题")
        paste({"title": "标" * 121, "content": "有效内容"}, "超长标题")
        paste({"title": "空内容", "content": ""}, "空内容")
        paste({"title": "空内容", "content": " \n\t "}, "纯空白内容")
        paste({"title": 123, "content": "内容"}, "非字符串标题")
        paste({"title": "缺正文"}, "缺少 content")
        paste({"title": "超长正文", "content": "a" * 2_000_001}, "正文超过 2,000,000 字符")
        expect_error(
            backend.json("POST", "/api/kbs/kb_missing/documents/text", {"title": "文档", "content": "有效内容"}),
            404,
            "not_found",
            "paste 到不存在知识库",
        )
    finally:
        backend.stop()


def test_multiformat_upload_and_parsers() -> None:
    backend = Backend("formats_upload", seed=False)
    try:
        kb_id = create_kb(backend, "格式测试")
        docx_bytes = make_docx_bytes()
        pdf_bytes = make_pdf_bytes(
            [
                "知渊知识库 PDF 文本抽取测试",
                "员工年假与切块参数 chunk_size 说明，带薪年假 5 天。",
                "第三行：RAG 检索增强生成。",
            ]
        )
        html_bytes = make_html_bytes()
        md_bytes = "# 多格式上传手册\n\n量子咖啡机维护指南：每月清洗冷凝器。\n".encode("utf-8")
        json_bytes = json.dumps({"name": "知渊", "chunk_size": 600, "enabled": True}, ensure_ascii=False).encode("utf-8")
        for filename, data in [
            ("employee_handbook.docx", docx_bytes),
            ("security.html", html_bytes),
            ("proof.pdf", pdf_bytes),
            ("path_plan.md", md_bytes),
            ("config.json", json_bytes),
        ]:
            write_fixture("formats_upload", filename, data)

        files = [
            ("员工手册.docx", docx_bytes),
            ("安全手册.html", html_bytes),
            ("证明.pdf", pdf_bytes),
            ("../路径穿越手册.md", md_bytes),
            ("配置.json", json_bytes),
        ]
        uploaded = backend.upload(kb_id, files)
        expect_status(uploaded, 201, "多文件上传")
        payload = uploaded.json
        ensure(payload["errors"] == [], f"全部合法文件 upload errors 应为空：{payload['errors']}")
        ensure(len(payload["documents"]) == 5, f"应入库 5 个文档，实际 {len(payload['documents'])}")
        by_filename = {doc["filename"]: doc for doc in payload["documents"]}
        ensure("路径穿越手册.md" in by_filename and "../路径穿越手册.md" not in by_filename, "filename 应只保留 basename")
        ensure(by_filename["员工手册.docx"]["source_type"] == "docx", "docx source_type 错误")
        ensure(by_filename["安全手册.html"]["source_type"] == "html", "html source_type 错误")
        ensure(by_filename["证明.pdf"]["source_type"] == "pdf", "pdf source_type 错误")
        ensure(by_filename["路径穿越手册.md"]["source_type"] == "md", "md source_type 错误")
        ensure(by_filename["配置.json"]["source_type"] == "json", "json source_type 错误")
        for doc in payload["documents"]:
            ensure(doc["status"] == "ready" and doc["error"] is None and doc["chunk_count"] >= 1, f"文档未就绪：{doc}")
            ensure("content" not in doc, "上传响应文档不应包含 content")
            saved = backend.data_dir / "uploads" / f"{doc['id']}.{doc['source_type']}"
            ensure(saved.is_file(), f"上传原件未按 doc_id.ext 保存：{saved.name}")

        def detail(filename: str) -> dict:
            doc = by_filename[filename]
            return backend.json("GET", f"/api/documents/{doc['id']}").json["document"]

        docx_detail = detail("员工手册.docx")
        ensure(docx_detail["title"] == "项目手册", f"docx 标题应取第一个 # 标题，实际 {docx_detail['title']}")
        docx_text = docx_detail["content"]
        for needle in ("# 项目手册", "## 安装步骤", "### 附录", "欢迎使用项目手册 第一页", "第二行", "参数 | 说明", "chunk_size | 切块大小"):
            ensure(needle in docx_text, f"docx 抽取缺少：{needle!r}")
        docx_chunks = backend.json("GET", f"/api/documents/{by_filename['员工手册.docx']['id']}/chunks").json["items"]
        ensure(any("安装步骤" in item["heading"] for item in docx_chunks), "docx 切块应保留标题路径「安装步骤」")
        ensure(any("附录" in item["heading"] for item in docx_chunks), "docx 数字样式标题应识别为附录小节")
        ensure(any("chunk_size | 切块大小" in item["content"] for item in docx_chunks), "docx 表格内容应完整进入分块")

        html_detail = detail("安全手册.html")
        ensure(html_detail["title"] == "安全手册", "html 标题应取 <h1>")
        html_text = html_detail["content"]
        ensure("# 安全手册" in html_text and "只有正文 & 内容" in html_text and "- 第一条" in html_text, "html 正文/实体/列表抽取不正确")
        ensure("A | B" in html_text, "html 表格单元格应以 | 连接")
        for forbidden in ("alert", "color:red", "SVG秘密", "NOSCRIPT秘密"):
            ensure(forbidden not in html_text, f"html 不应抽取脚本/样式/svg/noscript 内容：{forbidden}")
        for forbidden in ("alert", "SVG秘密"):
            ensure(all(forbidden not in item["content"] for item in backend.json("GET", f"/api/documents/{by_filename['安全手册.html']['id']}/chunks").json["items"]), "html 分块中不应出现被跳过标签内容")

        pdf_detail = detail("证明.pdf")
        ensure(pdf_detail["title"] == "证明", "PDF 标题应回退为文件名去扩展名")
        pdf_text = pdf_detail["content"]
        for needle in ("知渊知识库 PDF 文本抽取测试", "chunk_size", "带薪年假 5 天", "RAG 检索增强生成"):
            ensure(needle in pdf_text, f"PDF 抽取缺少：{needle!r}；实际={pdf_text!r}")

        md_detail = detail("路径穿越手册.md")
        ensure(md_detail["title"] == "多格式上传手册" and "量子咖啡机" in md_detail["content"], "md 上传内容/标题不正确")
        json_detail = detail("配置.json")
        ensure(json_detail["title"] == "配置" and json_detail["source_type"] == "json", "json 标题/source_type 不正确")
        ensure('\n  "name": "知渊"' in json_detail["content"], "可解析 JSON 应被格式化缩进")
        ensure(json_detail["filename"] == "配置.json", "中文 filename 应正确解码")

        # 混合上传：部分成功仍 201 + errors
        mixed = backend.upload(
            kb_id,
            [
                ("合法补充.md", "# 合法补充\n\n蓝鲸打印机维修电话是 400-123-4567。\n".encode("utf-8")),
                ("恶意.exe", b"MZ fake executable"),
                ("空文件.txt", b""),
            ],
        )
        expect_status(mixed, 201, "部分成功上传")
        ensure(len(mixed.json["documents"]) == 1 and mixed.json["documents"][0]["title"] == "合法补充", "部分成功应返回成功文档")
        errors = mixed.json["errors"]
        ensure(len(errors) == 2, f"部分成功应返回 2 条错误，实际 {errors}")
        err_by_name = {item["filename"]: item["message"] for item in errors}
        ensure("恶意.exe" in err_by_name and "不支持" in err_by_name["恶意.exe"], f"不支持扩展名应记入 errors：{err_by_name}")
        ensure("空文件.txt" in err_by_name and "为空" in err_by_name["空文件.txt"], f"空文件应记入 errors：{err_by_name}")

        # 全部失败
        all_bad = backend.upload(kb_id, [("恶意.exe", b"MZ")])
        err = expect_error(all_bad, 422, "unprocessable", "全部失败上传")
        ensure(err["message"] == "所有文件均解析失败" and err.get("details") and err["details"][0]["filename"] == "恶意.exe", "全部失败的 details 不正确")
        empty_only = backend.upload(kb_id, [("空.txt", b"")])
        err2 = expect_error(empty_only, 422, "unprocessable", "空文件全部失败")
        ensure("为空" in err2["details"][0]["message"], "空文件错误信息应可读")

        # PDF 边界情况：扫描件/文本过短、加密、损坏、DOCX 损坏
        scanned = make_pdf_bytes(["hi"])
        encrypted = make_pdf_bytes(
            [
                "知渊知识库 PDF 已加密但有文本层，本句用于测试加密检测。",
                "第二行足够的有效字符：员工年假与切块参数 chunk_size 说明。",
            ],
            encrypted=True,
        )
        corrupt_pdf = b"%PDF-1.4\nthis is not a real pdf object stream\n"
        bad_docx = b"PK\x03\x04 not really a zip"
        write_fixture("formats_upload", "scanned.pdf", scanned)
        write_fixture("formats_upload", "encrypted.pdf", encrypted)
        for filename, data, needle in [
            ("scanned.pdf", scanned, "扫描件"),
            ("encrypted.pdf", encrypted, "已加密"),
            ("corrupt.pdf", corrupt_pdf, "PDF"),
            ("corrupt.docx", bad_docx, "DOCX"),
        ]:
            response = backend.upload(kb_id, [(filename, data)])
            error = expect_error(response, 422, "unprocessable", f"坏文件 {filename}")
            ensure(needle in error["details"][0]["message"], f"{filename} 错误信息缺少 {needle}：{error}")
        ensure(backend.upload(kb_id, [("scan.txt", b"")]).status == 422, "空白 txt 应全部失败 422")

        # 直接调用解析器：UnsupportedTypeError 携带 415 语义（HTTP 上传中按契约记入 errors）
        try:
            parse_bytes(b"x", "malware.exe")
        except UnsupportedTypeError as exc:
            ensure(exc.status == 415 and exc.code == "unsupported_type", "UnsupportedTypeError 应携带 415/unsupported_type")
        else:
            raise AssertionError("不支持的扩展名应抛 UnsupportedTypeError")
        try:
            parse_bytes(scanned, "scanned.pdf")
        except ParseError as exc:
            ensure(exc.message == PDF_TEXT_ERROR, "PDF 无文本错误文案应与契约一致")
        else:
            raise AssertionError("扫描件 PDF 应抛 ParseError")
        ensure(derive_title("正文\n# 第一个标题\n# 第二个", "x.txt") == "第一个标题", "derive_title 应取第一个 # 标题")
        ensure(derive_title("正文没有标题", "abc.def.txt") == "abc.def", "derive_title 应回退为去扩展名文件名")

        # PDF 内容操作符：字面量转义、TJ 数组、' 与 " 换行
        operator_pdf = make_simple_content_pdf(
            b"BT /F1 12 Tf 72 720 Td "
            b"(Hello PDF literal line with \\(escaped\\) parentheses and octal \\101.) Tj "
            b"0 -20 Td [(Second line via) -350 (TJ array text inside PDF.)] TJ "
            b"0 -20 Td (Third line via single quote operator.) ' "
            b"0 0 (Fourth line via double quote operator.) \" ET"
        )
        write_fixture("formats_upload", "pdf_operators.pdf", operator_pdf)
        operator_text, _ = parse_bytes(operator_pdf, "pdf_operators.pdf")
        for needle in (
            "Hello PDF literal line",
            "(escaped) parentheses",
            "octal A",
            "Second line via TJ array text inside PDF",
            "Third line via single quote operator",
            "Fourth line via double quote operator",
        ):
            ensure(needle in operator_text, f"PDF 操作符抽取缺少：{needle!r}；实际={operator_text!r}")

        # 多格式库检索
        hits = search_query(backend, kb_id, "知渊知识库 PDF 文本抽取")["results"]
        ensure(hits and hits[0]["doc_title"] == "证明", "PDF 文本应可被检索命中")
        hits2 = search_query(backend, kb_id, "蓝鲸打印机维修电话")["results"]
        ensure(hits2 and hits2[0]["doc_title"] == "合法补充", "混合上传成功文档应可检索")
        hits3 = search_query(backend, kb_id, "量子咖啡机维护指南")["results"]
        ensure(hits3 and hits3[0]["doc_id"] == by_filename["路径穿越手册.md"]["id"], "markdown 文档应可检索")
    finally:
        backend.stop()


# ---------------------------------------------------------------------------
# 4. 检索质量、阈值与 top_k
# ---------------------------------------------------------------------------


def test_search_quality_and_stopwords() -> None:
    backend = Backend("search_quality", seed=True)
    try:
        ensure(tokenize("年假有5天") == ["年假", "假有", "5", "天"], f"tokenize 混合结果异常：{tokenize('年假有5天')}")
        ensure(tokenize_query("什么是 RAG") == ["rag"], f"问句停用二元组过滤异常：{tokenize_query('什么是 RAG')}")
        ensure(tokenize_query("chunk_size 建议")[:3] == ["chunk_size", "chunk", "size"], "英文带下划线词应保留整体和子词")
        ensure("的" not in tokenize_query("这是什么") or tokenize_query("这是什么") == tokenize("这是什么"), "全被过滤时应回退未过滤词")

        def get(query: str, top_k: object = _UNSET) -> dict:
            return search_query(backend, "kb_default", query, top_k)

        rag = get("什么是 RAG")
        ensure(rag["results"], "「什么是 RAG」应有结果")
        top = rag["results"][0]
        ensure(top["doc_title"] == "检索增强生成（RAG）技术白皮书", f"「什么是 RAG」首选应命中白皮书：{top['doc_title']} / {top['heading']}")
        ensure("什么是 RAG" in top["heading"], f"应命中白皮书「1. 什么是 RAG」小节：{top['heading']}")
        ensure(top["score"] >= 0.12 and 0 <= top["score"] <= 1, "score 应在 [0,1] 且 >= 0.12")
        ensure(set(top) == {"chunk_id", "doc_id", "doc_title", "heading", "seq", "content", "snippet", "score"}, "检索结果字段集合不符")
        ensure(top["snippet"].endswith("…") and len(top["snippet"]) <= 181, "snippet 应截取约 180 字并以省略号结尾")
        ensure("content" in top and len(top["content"]) >= len(top["snippet"]) - 1, "检索结果应同时包含完整 content")
        for item in rag["results"]:
            ensure(item["score"] >= 0.12, f"结果分数低于默认阈值：{item['score']}")
        ensure([item["score"] for item in rag["results"]] == sorted((item["score"] for item in rag["results"]), reverse=True), "结果应按 score 降序")
        ensure(isinstance(rag["took_ms"], int) and rag["took_ms"] >= 0 and rag["query"] == "什么是 RAG", "检索响应元数据不正确")

        chunk = get("切块大小建议多少")
        ensure(any("切块策略" in item["heading"] and item["doc_title"] == "检索增强生成（RAG）技术白皮书" for item in chunk["results"][:3]), f"「切块大小建议多少」应命中切块策略：{[(r['doc_title'], r['heading']) for r in chunk['results']]}")
        chunk2 = get("chunk_size 建议")
        ensure(chunk2["results"] and chunk2["results"][0]["doc_title"] == "检索增强生成（RAG）技术白皮书" and "切块策略" in chunk2["results"][0]["heading"], f"中英混合 chunk_size 建议应命中切块策略：{[(r['doc_title'], r['heading']) for r in chunk2['results']]}")

        leave = get("年假有几天")
        ensure(leave["results"] and leave["results"][0]["doc_title"] == "企业知识库落地实践笔记", "年假问题应命中企业知识库落地实践笔记")
        ensure("示例问答" in leave["results"][0]["heading"] and "年假" in leave["results"][0]["content"], f"年假问题应命中示例问答小节：{leave['results'][0]['heading']}")

        extractive = get("未配置模型时怎么回答")
        ensure(extractive["results"] and extractive["results"][0]["doc_title"] == "知渊 RAG 知识库使用指南", "未配置模型问题应命中知渊使用指南")
        ensure(any("抽取式" in item["content"] and "未配置模型" in item["content"] for item in extractive["results"]), "未配置模型问题结果应包含抽取式相关片段")

        for unrelated in ("今天天气怎么样", "法国首都是哪里", "What is the weather today", "火星殖民计划预算"):
            result = get(unrelated)
            ensure(result["results"] == [], f"无关问题「{unrelated}」应返回空：{[r['doc_title'] for r in result['results']]}")

        single = get("年")
        ensure(len(single["results"]) > 0, "单汉字查询应通过 LIKE 降级召回")
        ensure(all(item["score"] >= 0.12 for item in single["results"]), "LIKE 降级结果也应经过阈值过滤")

        one = get("什么是 RAG", 1)
        ensure(len(one["results"]) == 1, "top_k=1 应只返回 1 条")
        high = get("什么是 RAG", 99)
        ensure(len(high["results"]) == 10, f"top_k=99 应夹在 10，实际 {len(high['results'])}")
        clamp_low = get("什么是 RAG", 0)
        ensure(len(clamp_low["results"]) == 1, "top_k=0 应夹到 1")
        expect_error(backend.json("POST", "/api/search", {"kb_id": "kb_default", "query": "RAG", "top_k": "3"}), 400, "bad_request", "top_k 非整数")
        expect_error(backend.json("POST", "/api/search", {"kb_id": "kb_default", "query": "   "}), 400, "bad_request", "空 query")
        expect_error(backend.json("POST", "/api/search", {"kb_id": "kb_default", "query": "a" * 2001}), 400, "bad_request", "超长 query")
        expect_error(backend.json("POST", "/api/search", {"kb_id": "kb_nope", "query": "RAG"}), 404, "not_found", "检索不存在库")
    finally:
        backend.stop()


# ---------------------------------------------------------------------------
# 5. 删除清理（FTS/原件）与删最后一个库回退
# ---------------------------------------------------------------------------


def test_delete_cleanup_and_last_kb_fallback() -> None:
    backend = Backend("delete_cleanup", seed=True)
    try:
        kb_id = create_kb(backend, "清理测试")
        doc = backend.json(
            "POST",
            f"/api/kbs/{kb_id}/documents/text",
            {
                "title": "量子咖啡机手册",
                "content": "# 量子咖啡机手册\n\n量子咖啡机维护指南：每月清洗冷凝器，每季度更换密封圈。\n\n## 报修流程\n\n拨打分机 8899 登记。",
            },
        ).json["document"]
        hits = search_query(backend, kb_id, "量子咖啡机维护")["results"]
        ensure(hits and hits[0]["doc_id"] == doc["id"], "删除前应能检索到粘贴文档")
        conn = db_connect(backend.data_dir)
        try:
            chunk_count = conn.execute("SELECT COUNT(*) FROM chunks WHERE doc_id = ?", (doc["id"],)).fetchone()[0]
            fts_count = conn.execute(
                "SELECT COUNT(*) FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE c.doc_id = ?",
                (doc["id"],),
            ).fetchone()[0]
            ensure(chunk_count == doc["chunk_count"] and fts_count == chunk_count, "粘贴文档 chunks 与 FTS 行数应一致")
        finally:
            conn.close()
        expect_status(backend.json("DELETE", f"/api/documents/{doc['id']}"), 200, "删除粘贴文档")
        expect_error(backend.json("GET", f"/api/documents/{doc['id']}"), 404, "not_found", "删除后详情")
        expect_error(backend.json("GET", f"/api/documents/{doc['id']}/chunks"), 404, "not_found", "删除后分块")
        ensure(search_query(backend, kb_id, "量子咖啡机维护")["results"] == [], "删除后不应再检索到文档")
        conn = db_connect(backend.data_dir)
        try:
            ensure(conn.execute("SELECT COUNT(*) FROM chunks WHERE doc_id = ?", (doc["id"],)).fetchone()[0] == 0, "删除文档后 chunks 应清空")
            ensure(conn.execute("SELECT COUNT(*) FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE c.doc_id = ?", (doc["id"],)).fetchone()[0] == 0, "删除文档后 FTS 应无残留")
        finally:
            conn.close()

        # 上传文档：删除时同时删 uploads 原件
        md_data = "# 蓝鲸打印机\n\n蓝鲸牌打印机的维修电话是 400-123-4567，报修需提供设备序列号。\n".encode("utf-8")
        uploaded = backend.upload(kb_id, [("printer.md", md_data)])
        expect_status(uploaded, 201, "上传待删除文档")
        up_doc = uploaded.json["documents"][0]
        upload_path = backend.data_dir / "uploads" / f"{up_doc['id']}.md"
        ensure(upload_path.is_file(), "上传原件应存在")
        ensure(search_query(backend, kb_id, "蓝鲸打印机维修电话")["results"], "上传文档删除前应可检索")
        expect_status(backend.json("DELETE", f"/api/documents/{up_doc['id']}"), 200, "删除上传文档")
        ensure(not upload_path.exists(), "删除文档应同时删除 uploads 原件")
        ensure(search_query(backend, kb_id, "蓝鲸打印机维修电话")["results"] == [], "删除上传文档后不应可检索")
        conn = db_connect(backend.data_dir)
        try:
            ensure(conn.execute("SELECT COUNT(*) FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE c.doc_id = ?", (up_doc["id"],)).fetchone()[0] == 0, "上传文档删除后 FTS 无残留")
        finally:
            conn.close()

        # 整库删除：需清理 FTS、分块、原件，且不返回 fallback（仍有默认库）
        second = backend.json(
            "POST",
            f"/api/kbs/{kb_id}/documents/text",
            {"title": "待删整库文档", "content": "整库清理测试：紫色海豚飞行器每天需要校准三次。"},
        ).json["document"]
        second_path = backend.data_dir / "uploads" / f"{second['id']}.txt"
        ensure(not second_path.exists(), "粘贴文档不应生成 uploads 文件")
        expect_status(backend.json("DELETE", f"/api/kbs/{kb_id}"), 200, "删除整库")
        conn = db_connect(backend.data_dir)
        try:
            ensure(conn.execute("SELECT COUNT(*) FROM chunks WHERE kb_id = ?", (kb_id,)).fetchone()[0] == 0, "整库删除后 chunks 应清空")
            ensure(conn.execute("SELECT COUNT(*) FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE c.kb_id = ?", (kb_id,)).fetchone()[0] == 0, "整库删除后 FTS 应无残留")
            ensure(conn.execute("SELECT COUNT(*) FROM chunks_fts LEFT JOIN chunks c ON c.id = chunks_fts.rowid WHERE c.id IS NULL").fetchone()[0] == 0, "全库不应存在孤儿 FTS 行")
        finally:
            conn.close()

        # 删除最后一个库（默认库，带种子）
        resp = backend.json("DELETE", "/api/kbs/kb_default")
        expect_status(resp, 200, "删除最后一个库")
        ensure(resp.json.get("ok") is True and resp.json.get("fallback_kb_id") == "kb_default", "删除最后库应返回 fallback_kb_id")
        kbs = backend.json("GET", "/api/kbs").json["items"]
        ensure(len(kbs) == 1 and kbs[0]["id"] == "kb_default" and kbs[0]["doc_count"] == 3, "删除最后库后应自动重建并灌入 3 篇种子")
        docs = backend.json("GET", "/api/kbs/kb_default/documents").json["items"]
        ensure(len(docs) == 3 and all(item["status"] == "ready" for item in docs), "重建默认库后种子文档应就绪")
        conn = db_connect(backend.data_dir)
        try:
            chunk_total = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
            fts_total = conn.execute("SELECT COUNT(*) FROM chunks_fts").fetchone()[0]
            orphans = conn.execute("SELECT COUNT(*) FROM chunks_fts LEFT JOIN chunks c ON c.id = chunks_fts.rowid WHERE c.id IS NULL").fetchone()[0]
            ensure(chunk_total == fts_total and orphans == 0, f"重建后 FTS 应无残留：chunks={chunk_total}, fts={fts_total}, orphans={orphans}")
        finally:
            conn.close()
        ensure(search_query(backend, "kb_default", "什么是 RAG")["results"], "重建默认库后检索应恢复正常")
    finally:
        backend.stop()


# ---------------------------------------------------------------------------
# 6. 设置、top_k、reindex 与掩码持久化
# ---------------------------------------------------------------------------


def test_settings_topk_and_reindex() -> None:
    backend = Backend("settings_reindex", seed=True)
    try:
        settings = backend.json("GET", "/api/settings").json
        ensure(set(settings) == {"llm", "retrieval"}, "设置顶层字段应为 llm/retrieval")
        ensure(set(settings["llm"]) == {"base_url", "api_key_set", "api_key_masked", "model", "temperature", "timeout_sec"}, f"llm 设置字段不符：{settings['llm']}")
        ensure("api_key" not in settings["llm"], "GET 设置不应返回明文 api_key 字段")
        ensure(settings["llm"]["base_url"] == "" and settings["llm"]["api_key_set"] is False and settings["llm"]["api_key_masked"] == "" and settings["llm"]["model"] == "", "默认 llm 设置不符")
        ensure(settings["llm"]["temperature"] == 0.2 and settings["llm"]["timeout_sec"] == 120, "默认温度/超时不符")
        ensure(settings["retrieval"] == {"top_k": 5, "chunk_size": 600, "chunk_overlap": 80, "min_score": 0.12}, "默认检索参数不符")

        updated = backend.json("PUT", "/api/settings", {"retrieval": {"top_k": 2}})
        expect_status(updated, 200, "更新 top_k")
        ensure(updated.json["retrieval"]["top_k"] == 2, "top_k 未更新为 2")
        default_search = search_query(backend, "kb_default", "什么是 RAG")
        ensure(len(default_search["results"]) == 2, f"settings.top_k=2 应限制默认返回 2 条，实际 {len(default_search['results'])}")
        override = search_query(backend, "kb_default", "什么是 RAG", 3)
        ensure(len(override["results"]) == 3, "请求 top_k=3 应覆盖设置")
        override_one = search_query(backend, "kb_default", "什么是 RAG", 1)
        ensure(len(override_one["results"]) == 1, "请求 top_k=1 应只返回 1 条")

        # 重建索引：准备较长文本
        kb_id = create_kb(backend, "重建测试")
        long_content = (
            "## 观测日志\n\n"
            + ("星云观测站记录：每晚需要校准光谱仪并记录温度与湿度。" * 30)
        )
        created = backend.json(
            "POST",
            f"/api/kbs/{kb_id}/documents/text",
            {"title": "星云观测记录", "content": "# 星云观测站\n\n" + long_content},
        )
        expect_status(created, 201, "导入重建测试文档")
        doc_id = created.json["document"]["id"]
        initial_chunks = created.json["document"]["chunk_count"]
        ensure(initial_chunks >= 2, "重建测试文档初始应有多个块")
        updated2 = backend.json("PUT", "/api/settings", {"retrieval": {"chunk_size": 200, "chunk_overlap": 0}})
        expect_status(updated2, 200, "更新 chunk_size=200, chunk_overlap=0")
        ensure(updated2.json["retrieval"]["chunk_size"] == 200 and updated2.json["retrieval"]["chunk_overlap"] == 0, "分块设置更新失败")
        reindexed = backend.json("POST", f"/api/kbs/{kb_id}/reindex")
        expect_status(reindexed, 200, "重建索引")
        ensure(reindexed.json.get("ok") is True and reindexed.json["documents"] == 1, "reindex 返回 documents 不正确")
        new_chunks = reindexed.json["chunks"]
        ensure(new_chunks > initial_chunks, f"chunk_size 调小后块数应增加：初始 {initial_chunks}，重建后 {new_chunks}")
        chunks_resp = backend.json("GET", f"/api/documents/{doc_id}/chunks").json["items"]
        ensure(len(chunks_resp) == new_chunks, "reindex 返回 chunks 数应等于实际分块数")
        ensure([item["seq"] for item in chunks_resp] == list(range(new_chunks)), "reindex 后 seq 应重新连续编号")
        ensure(max(len(item["content"]) for item in chunks_resp) <= 240, "chunk_size=200 时块长不应超过 1.2×200")
        ensure(all(item["heading"].startswith("星云观测站") for item in chunks_resp), "reindex 后标题路径应保留")
        conn = db_connect(backend.data_dir)
        try:
            db_chunks = conn.execute("SELECT COUNT(*) FROM chunks WHERE kb_id = ?", (kb_id,)).fetchone()[0]
            fts_rows = conn.execute("SELECT COUNT(*) FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE c.kb_id = ?", (kb_id,)).fetchone()[0]
            doc_info = conn.execute("SELECT chunk_count, char_count FROM documents WHERE id = ?", (doc_id,)).fetchone()
            ensure(db_chunks == fts_rows == new_chunks == doc_info["chunk_count"], "reindex 后 DB/FTS/文档 chunk_count 应一致")
        finally:
            conn.close()
        kbs = backend.json("GET", "/api/kbs").json["items"]
        ensure(next(item for item in kbs if item["id"] == kb_id)["chunk_count"] == new_chunks, "知识库 chunk_count 应随 reindex 更新")
        ensure(search_query(backend, kb_id, "星云观测站光谱仪")["results"], "reindex 后检索应仍可用")

        # 调大 chunk_size 再重建，块数应减少
        expect_status(backend.json("PUT", "/api/settings", {"retrieval": {"chunk_size": 600, "chunk_overlap": 80}}), 200, "恢复分块设置")
        reindexed2 = backend.json("POST", f"/api/kbs/{kb_id}/reindex")
        expect_status(reindexed2, 200, "二次重建索引")
        ensure(reindexed2.json["chunks"] < new_chunks, "chunk_size 调大后块数应减少")
        expect_error(backend.json("POST", "/api/kbs/kb_missing/reindex"), 404, "not_found", "重建不存在库")

        # 设置越界与类型错误
        invalid_payloads = [
            ({"retrieval": {"top_k": 0}}, "top_k=0"),
            ({"retrieval": {"top_k": 11}}, "top_k=11"),
            ({"retrieval": {"top_k": 1.5}}, "top_k=1.5"),
            ({"retrieval": {"top_k": "3"}}, "top_k 字符串"),
            ({"retrieval": {"top_k": True}}, "top_k 布尔"),
            ({"retrieval": {"chunk_size": 199}}, "chunk_size=199"),
            ({"retrieval": {"chunk_size": 2001}}, "chunk_size=2001"),
            ({"retrieval": {"chunk_size": 600.5}}, "chunk_size 浮点"),
            ({"retrieval": {"chunk_overlap": -1}}, "chunk_overlap=-1"),
            ({"retrieval": {"chunk_overlap": 501}}, "chunk_overlap=501"),
            ({"retrieval": {"chunk_size": 200, "chunk_overlap": 200}}, "overlap==size"),
            ({"retrieval": {"chunk_size": 400, "chunk_overlap": 500}}, "overlap>size"),
            ({"retrieval": {"min_score": -0.01}}, "min_score<0"),
            ({"retrieval": {"min_score": 1.01}}, "min_score>1"),
            ({"retrieval": {"min_score": "0.2"}}, "min_score 字符串"),
            ({"llm": {"temperature": -0.1}}, "temperature<0"),
            ({"llm": {"temperature": 2.1}}, "temperature>2"),
            ({"llm": {"temperature": "0.2"}}, "temperature 字符串"),
            ({"llm": {"base_url": "ftp://example.com/v1"}}, "base_url ftp"),
            ({"llm": {"base_url": "not-a-url"}}, "base_url 非 URL"),
            ({"llm": {"base_url": "http://"}}, "base_url 无主机"),
            ({"llm": {"base_url": 123}}, "base_url 非字符串"),
            ({"llm": {"model": 123}}, "model 非字符串"),
            ({"llm": {"api_key": 123}}, "api_key 非字符串"),
            ({"llm": "bad"}, "llm 非对象"),
            ({"retrieval": []}, "retrieval 非对象"),
        ]
        before = backend.json("GET", "/api/settings").json
        for payload, label in invalid_payloads:
            err = expect_error(backend.json("PUT", "/api/settings", payload), 400, "bad_request", f"非法设置 {label}")
            ensure(err["message"], "非法设置应返回具体提示")
        after = backend.json("GET", "/api/settings").json
        ensure(before == after, "非法设置请求不应改变当前生效配置")

        # 合法边界值
        boundary = backend.json("PUT", "/api/settings", {"retrieval": {"top_k": 1, "chunk_size": 200, "chunk_overlap": 500, "min_score": 0.0}})
        # 上句 chunk_overlap=500 与 chunk_size=200 不合法，应 400
        expect_error(boundary, 400, "bad_request", "边界非法 overlap")
        valid_boundary = backend.json("PUT", "/api/settings", {"retrieval": {"top_k": 10, "chunk_size": 600, "chunk_overlap": 500, "min_score": 0}})
        expect_status(valid_boundary, 200, "合法边界检索设置")
        ensure(valid_boundary.json["retrieval"]["top_k"] == 10 and valid_boundary.json["retrieval"]["chunk_overlap"] == 500 and valid_boundary.json["retrieval"]["min_score"] == 0.0, "合法边界设置未生效")
        temp = backend.json("PUT", "/api/settings", {"llm": {"temperature": 0, "base_url": ""}})
        expect_status(temp, 200, "合法 llm 边界设置")
        ensure(temp.json["llm"]["temperature"] == 0.0 and temp.json["llm"]["timeout_sec"] == 120, "temperature/base_url 更新异常")
        # PUT 不允许改 timeout_sec：未知字段忽略
        ignored = backend.json("PUT", "/api/settings", {"llm": {"timeout_sec": 5}})
        expect_status(ignored, 200, "timeout_sec 不在 PUT 开放范围，应忽略")
        ensure(ignored.json["llm"]["timeout_sec"] == 120, "timeout_sec 应固定为默认 120")
    finally:
        backend.stop()


def test_settings_masking_persistence_and_env() -> None:
    backend = Backend("settings_mask", seed=False)
    restarted = None
    try:
        secret = "sk-test-MASK-abcd9876"
        response = backend.json(
            "PUT",
            "/api/settings",
            {
                "llm": {
                    "base_url": "http://127.0.0.1:9/v1",
                    "api_key": secret,
                    "model": "demo-model",
                    "temperature": 0.7,
                }
            },
        )
        expect_status(response, 200, "保存 LLM 设置")
        ensure(secret not in response.text, "保存设置的响应不应包含明文 key")
        settings = response.json
        ensure("api_key" not in settings["llm"], "设置响应不应有 api_key 明文键")
        ensure(settings["llm"]["api_key_set"] is True and settings["llm"]["api_key_masked"] == "sk-***9876", f"脱敏格式不符：{settings['llm']}")
        ensure(settings["llm"]["base_url"] == "http://127.0.0.1:9/v1" and settings["llm"]["model"] == "demo-model" and settings["llm"]["temperature"] == 0.7, "LLM 设置未保存")
        saved_file = backend.data_dir / "settings.json"
        ensure(saved_file.is_file(), "settings.json 应写入临时数据目录")
        stored = json.loads(saved_file.read_text(encoding="utf-8"))
        ensure(stored["llm"]["api_key"] == secret, "settings.json 应保存密钥")
        ensure(not (PROJECT_ROOT / "data" / "settings.json").exists() or secret not in (PROJECT_ROOT / "data" / "settings.json").read_text(encoding="utf-8", errors="ignore"), "正式 data 不应被临时测试写入")

        get_response = backend.json("GET", "/api/settings")
        ensure(secret not in get_response.text and get_response.json["llm"]["api_key_masked"] == "sk-***9876", "GET 设置应脱敏")
        # 省略 api_key 与 null 都保持
        keep1 = backend.json("PUT", "/api/settings", {"llm": {"model": "demo-model-2"}})
        expect_status(keep1, 200, "省略 api_key 更新模型")
        ensure(keep1.json["llm"]["api_key_set"] is True and keep1.json["llm"]["api_key_masked"] == "sk-***9876" and keep1.json["llm"]["model"] == "demo-model-2", "省略 api_key 不应清除密钥")
        keep2 = backend.json("PUT", "/api/settings", {"llm": {"api_key": None, "temperature": 1.2}})
        expect_status(keep2, 200, "api_key=null")
        ensure(keep2.json["llm"]["api_key_set"] is True and keep2.json["llm"]["temperature"] == 1.2, "api_key=null 应保持密钥")
        # 空字符串清除
        cleared = backend.json("PUT", "/api/settings", {"llm": {"api_key": ""}})
        expect_status(cleared, 200, "清除 api_key")
        ensure(cleared.json["llm"]["api_key_set"] is False and cleared.json["llm"]["api_key_masked"] == "", "空字符串应清除密钥")
        stored_cleared = json.loads(saved_file.read_text(encoding="utf-8"))
        ensure(stored_cleared["llm"].get("api_key") == "", "清除后 settings.json 应保存空密钥以覆盖环境变量")
        # 再次设置并重启
        second_secret = "sk-second-9876"
        set_again = backend.json("PUT", "/api/settings", {"llm": {"api_key": second_secret}})
        expect_status(set_again, 200, "重新设置 key")
        backend.stop()
        restarted = Backend(
            "settings_mask",
            seed=True,
            data_dir=TMP_ROOT / "cases" / "settings_mask" / "data",
        )
        after_restart = restarted.json("GET", "/api/settings").json
        ensure(after_restart["llm"]["api_key_set"] is True and after_restart["llm"]["api_key_masked"] == "sk-***9876", "重启后密钥应保持脱敏状态")
        ensure(after_restart["llm"]["model"] == "demo-model-2" and after_restart["llm"]["temperature"] == 1.2, "重启后其他设置应持久化")
        health = restarted.json("GET", "/api/health").json
        ensure(health["mode"] == "llm" and health["llm_configured"] is True and health["model"] == "demo-model-2", "重启后 health 应反映 LLM 已配置")
    finally:
        backend.stop()
        if restarted is not None:
            restarted.stop()

    env_backend = None
    try:
        env = {
            "RAG_LLM_BASE_URL": "https://env.example/v1",
            "RAG_LLM_API_KEY": "env-secret-key-9876",
            "RAG_LLM_MODEL": "env-model",
        }
        env_backend = Backend("settings_env", seed=False, env=env)
        eff = env_backend.json("GET", "/api/settings").json
        ensure(eff["llm"]["base_url"] == "https://env.example/v1" and eff["llm"]["model"] == "env-model" and eff["llm"]["api_key_set"] is True, "环境变量应作为默认 LLM 配置生效")
        ensure(eff["llm"]["api_key_masked"] == "env***9876", "环境变量密钥也应脱敏")
        health = env_backend.json("GET", "/api/health").json
        ensure(health["llm_configured"] is True and health["mode"] == "llm" and health["model"] == "env-model", "环境变量配置应使 health 进入 llm 模式")
        # 文件设置优先于环境变量
        overridden = env_backend.json("PUT", "/api/settings", {"llm": {"model": "file-model"}})
        expect_status(overridden, 200, "文件覆盖环境变量模型")
        ensure(overridden.json["llm"]["base_url"] == "https://env.example/v1" and overridden.json["llm"]["model"] == "file-model" and overridden.json["llm"]["api_key_set"] is True, "settings.json 应覆盖环境变量且不丢其余 env 字段")
        raw_file = json.loads((TMP_ROOT / "cases" / "settings_env" / "data" / "settings.json").read_text(encoding="utf-8"))
        ensure("api_key" not in raw_file.get("llm", {}), "未显式设置 key 时不应把环境变量密钥写入文件")
        cleared_env = env_backend.json("PUT", "/api/settings", {"llm": {"api_key": ""}})
        expect_status(cleared_env, 200, "空字符串清除 env 密钥")
        ensure(cleared_env.json["llm"]["api_key_set"] is False, "文件中空密钥应覆盖环境变量密钥")
    finally:
        if env_backend is not None:
            env_backend.stop()


# ---------------------------------------------------------------------------
# 7. 抽取式问答（非流式 + 流式 + 无答案）
# ---------------------------------------------------------------------------


def test_chat_extractive_nonstream_and_stream() -> None:
    backend = Backend("chat_extractive", seed=True)
    try:
        history = [
            {"role": "system", "content": "不应发送的系统消息"},
            {"role": "user", "content": "你好"},
            {"role": "assistant", "content": "你好，请问想了解哪项制度？"},
            {"role": "tool", "content": "不应发送的工具消息"},
            {"role": "user", "content": "公司年假怎么规定？"},
        ]
        resp = backend.json(
            "POST",
            "/api/chat",
            {"kb_id": "kb_default", "question": "年假有几天", "stream": False, "top_k": 3, "history": history},
        )
        expect_status(resp, 200, "非流式抽取式问答")
        payload = resp.json
        ensure(payload["mode"] == "extractive" and payload["model"] is None, "未配置 LLM 时 mode/model 不正确")
        ensure(payload["no_result"] is False and payload["citations"], "年假问题应有命中与引用")
        ensure(isinstance(payload["elapsed_ms"], int) and payload["elapsed_ms"] >= 0, "elapsed_ms 应为非负整数")
        ensure(payload["answer"].startswith("根据知识库中的相关内容"), f"抽取式答案抬头不符：{payload['answer'][:40]}")
        refs = [int(num) for num in re.findall(r"\[(\d+)\]", payload["answer"])]
        ensure(refs, "抽取式 answer 应包含 [n] 引用")
        ensure(all(1 <= num <= len(payload["citations"]) for num in refs), f"answer 引用编号应全部在 citations 范围内：refs={refs}, citations={len(payload['citations'])}")
        ensure(len(set(refs)) <= 3, "citations 应不超过 top_k")
        answer_plain = re.sub(r"\[\d+\]", "", payload["answer"])
        ensure("不应发送的系统消息" not in answer_plain and "不应发送的工具消息" not in answer_plain, "历史消息不应出现在抽取式答案中")
        for index, citation in enumerate(payload["citations"], start=1):
            ensure(citation["index"] == index, "citation.index 应从 1 连续递增")
            ensure(set(citation) == {"index", "chunk_id", "doc_id", "doc_title", "heading", "seq", "snippet", "content", "score"}, f"citation 字段集合不符：{set(citation)}")
            ensure(citation["doc_title"] and isinstance(citation["heading"], str) and citation["content"], "citation 应包含标题/小节/内容")
            ensure(isinstance(citation["snippet"], str) and citation["snippet"], "citation 应包含 snippet")
            ensure(0 <= citation["score"] <= 1, "citation.score 应在 [0,1]")
        ensure(any("年假" in item["content"] for item in payload["citations"]), "citations 应包含年假相关片段")

        # 流式抽取式
        stream_resp = backend.json(
            "POST",
            "/api/chat",
            {"kb_id": "kb_default", "question": "什么是 RAG", "top_k": 2, "stream": True},
        )
        expect_status(stream_resp, 200, "流式抽取式问答")
        ensure("text/event-stream" in stream_resp.headers.get("content-type", ""), "流式响应 Content-Type 应为 text/event-stream")
        ensure(stream_resp.headers.get("cache-control") == "no-cache", "SSE 缺少 Cache-Control: no-cache")
        ensure(stream_resp.headers.get("x-accel-buffering") == "no", "SSE 缺少 X-Accel-Buffering: no")
        events = parse_sse(stream_resp.raw)
        names = [name for name, _ in events]
        ensure(names[0] == "meta" and names[-1] == "done", f"SSE 事件顺序应以 meta 开始、done 结束：{names}")
        ensure(all(name in ("delta", "done") for name in names[1:]), f"meta 后只能是 delta…done：{names}")
        ensure(names.count("delta") >= 1 and names.count("done") == 1, "应至少有一个 delta 且只有一个 done")
        meta = events[0][1]
        ensure(meta["mode"] == "extractive" and meta["model"] is None and meta["no_result"] is False, "流式 meta 字段错误")
        ensure(len(meta["citations"]) == 2, "top_k=2 的流式 meta 应返回 2 条 citations")
        ensure(set(meta) == {"mode", "model", "citations", "no_result"}, "meta 字段集合不符")
        deltas = [data["text"] for name, data in events if name == "delta"]
        ensure(all(isinstance(text, str) and text for text in deltas), "delta.text 应为非空字符串")
        streamed_answer = "".join(deltas)
        ensure(streamed_answer.startswith("根据知识库中的相关内容"), "流式抽取式答案内容异常")
        stream_refs = [int(num) for num in re.findall(r"\[(\d+)\]", streamed_answer)]
        ensure(stream_refs and all(1 <= num <= len(meta["citations"]) for num in stream_refs), "流式答案引用应在 citations 范围内")
        ensure(isinstance(events[-1][1]["elapsed_ms"], int) and events[-1][1]["elapsed_ms"] >= 0, "done.elapsed_ms 应为非负整数")
        ensure(meta["citations"][0]["doc_title"] and meta["citations"][0]["heading"] and meta["citations"][0]["content"] and meta["citations"][0]["score"] >= 0.12, "citations[0] 内容/分数异常")

        # 无答案：非流式与流式
        for question in ("今天天气怎么样", "法国首都是哪里"):
            no = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": question, "stream": False})
            expect_status(no, 200, f"无答案非流式 {question}")
            ensure(no.json["no_result"] is True and no.json["citations"] == [], "无关问题应 no_result=true 且 citations 为空")
            ensure(no.json["mode"] == "extractive" and no.json["model"] is None, "无答案时 mode/model 仍应为当前模式")
            ensure("没有找到" in no.json["answer"] and "默认知识库" in no.json["answer"], f"无答案固定文案不符：{no.json['answer']}")
            ensure("[" not in no.json["answer"], "无答案文案不应带引用编号")
        no_stream = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "今天天气怎么样", "stream": True})
        expect_status(no_stream, 200, "无答案流式")
        no_events = parse_sse(no_stream.raw)
        ensure([name for name, _ in no_events] == ["meta"] + ["delta"] * (len(no_events) - 2) + ["done"], "无答案流式事件顺序错误")
        ensure(no_events[0][1]["no_result"] is True and no_events[0][1]["citations"] == [], "无答案流式 meta 应 no_result/citations 为空")
        no_text = "".join(data["text"] for name, data in no_events if name == "delta")
        ensure("没有找到" in no_text, "无答案流式应发送固定文案 delta")
        ensure(all(data["text"] for name, data in no_events if name == "delta"), "delta 不应发送空文本")

        # 历史字段容错
        ensure(backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": False, "history": []}).status == 200, "空 history 应允许")
        ensure(backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": False, "history": "bad"}).status == 400, "非数组 history 应 400")
        ensure(backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": False, "history": [{"role": "system", "content": "x"}, 5, {"role": "user", "content": 12}]}).status == 200, "history 中的无效项应被清洗忽略")
        expect_error(backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": "yes"}), 400, "bad_request", "stream 非布尔")
        expect_error(backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": ""}), 400, "bad_request", "空 question")
        expect_error(backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "问" * 2001}), 400, "bad_request", "超长 question")
    finally:
        backend.stop()


# ---------------------------------------------------------------------------
# 8. 假 OpenAI 兼容服务：测试连接、LLM 模式流式问答与错误
# ---------------------------------------------------------------------------


def test_fake_llm_connection() -> None:
    fake = FakeLLM()
    backend = Backend("llm_connection", seed=False)
    try:
        secret = "sk-test-secret-123456"
        key_headers = {"Authorization": f"Bearer {secret}"}

        # /models 正常
        resp = backend.json(
            "POST",
            "/api/settings/test",
            {"llm": {"base_url": fake.url, "api_key": secret, "model": "fake-model"}},
        )
        expect_status(resp, 200, "测试连接 /models 成功路径")
        result = resp.json
        ensure(result["ok"] is True and "fake-model" in result.get("models", []) and isinstance(result["latency_ms"], int), f"test_connection 成功结果异常：{result}")
        ensure(secret not in resp.text, "测试连接响应不应回显 key")
        ensure(fake.models_calls == 1 and fake.chat_calls == 0, "/models 成功后不应调用 chat")

        # /models 404 -> chat ping fallback
        fake.reset_calls()
        fake.models_mode = "404"
        fake.chat_mode = "sse"  # 非流式 ping 仍应优先返回 JSON
        resp = backend.json(
            "POST",
            "/api/settings/test",
            {"llm": {"base_url": fake.url, "api_key": secret, "model": "fake-model"}},
        )
        ensure(resp.json["ok"] is True and "对话接口验证" in resp.json["message"], f"/models 404 应 fallback 到 chat：{resp.json}")
        ensure(fake.models_calls == 1 and fake.chat_calls == 1, "/models 404 应触发一次 chat 验证")
        ping = fake.requests[-1]
        ensure(ping["model"] == "fake-model" and ping["stream"] is False and ping["max_tokens"] == 1 and ping["messages"][0]["content"] == "ping", f"chat ping 请求体不符：{ping}")
        ensure(fake.last_auth == f"Bearer {secret}", "测试连接应发送 Bearer 认证头")
        ensure("models" not in resp.json, "fallback 成功且无模型列表时不应伪造 models")

        # /models 结构不符 -> chat fallback
        fake.reset_calls()
        fake.models_mode = "bad"
        resp = backend.json(
            "POST",
            "/api/settings/test",
            {"llm": {"base_url": fake.url, "api_key": secret, "model": "fake-model"}},
        )
        ensure(resp.json["ok"] is True and fake.chat_calls == 1, "/models 结构不符应 fallback 到 chat")

        # /models 空列表 -> chat fallback
        fake.reset_calls()
        fake.models_mode = "empty"
        resp = backend.json(
            "POST",
            "/api/settings/test",
            {"llm": {"base_url": fake.url, "api_key": secret, "model": "fake-model"}},
        )
        ensure(resp.json["ok"] is True and fake.chat_calls == 1, "/models 空列表应 fallback 到 chat")

        # 401/429 不 fallback，可读失败
        for mode, needle in (("401", "认证失败"), ("429", "429")):
            fake.reset_calls()
            fake.models_mode = mode
            resp = backend.json(
                "POST",
                "/api/settings/test",
                {"llm": {"base_url": fake.url, "api_key": secret, "model": "fake-model"}},
            )
            expect_status(resp, 200, f"/models {mode} 仍应 HTTP 200")
            ensure(resp.json["ok"] is False and needle in resp.json["message"], f"/models {mode} 应返回可读失败：{resp.json}")
            ensure(secret not in resp.text and fake.chat_calls == 0, f"/models {mode} 不应泄露 key 或 fallback")
            fake.models_mode = "ok"

        # chat fallback 的 HTTP 失败
        fake.reset_calls()
        fake.models_mode = "404"
        for mode, needle in (("http401", "认证失败"), ("http429", "429")):
            fake.chat_mode = mode
            resp = backend.json(
                "POST",
                "/api/settings/test",
                {"llm": {"base_url": fake.url, "api_key": secret, "model": "fake-model"}},
            )
            expect_status(resp, 200, f"chat {mode} 仍应 HTTP 200")
            ensure(resp.json["ok"] is False and needle in resp.json["message"], f"chat {mode} 应失败且可读：{resp.json}")
            ensure(secret not in resp.text, f"chat {mode} 不应泄露 key")

        # 完整 /chat/completions 形式的 base_url
        fake.reset_calls()
        fake.models_mode = "404"
        fake.chat_mode = "json"
        resp = backend.json(
            "POST",
            "/api/settings/test",
            {"llm": {"base_url": fake.url + "/chat/completions", "api_key": secret, "model": "fake-model"}},
        )
        ensure(resp.json["ok"] is True and fake.models_calls == 1 and fake.chat_calls == 1, "完整 chat/completions URL 的测试连接应兼容")
        ensure(fake.models_queries == ["/v1/models"], f"/models 应从 chat/completions 基地址推导：{fake.models_queries}")

        # 网络不可达
        resp = backend.json(
            "POST",
            "/api/settings/test",
            {"llm": {"base_url": "http://127.0.0.1:1/v1", "api_key": secret, "model": "fake-model"}},
        )
        expect_status(resp, 200, "无网络测试连接仍应 HTTP 200")
        ensure(resp.json["ok"] is False and isinstance(resp.json["latency_ms"], int) and resp.json["message"], f"无网络应 ok:false：{resp.json}")
        ensure(secret not in resp.text, "网络错误不应泄露 key")

        # 缺少配置
        resp = backend.json("POST", "/api/settings/test", {"llm": {"base_url": "", "api_key": "", "model": ""}})
        expect_status(resp, 200, "缺配置仍应 HTTP 200")
        ensure(resp.json["ok"] is False and "配置" in resp.json["message"], f"缺配置应可读失败：{resp.json}")

        # 使用已保存配置与密钥：api_key="" 视为沿用保存密钥
        fake.reset_calls()
        fake.models_mode = "ok"
        saved = backend.json(
            "PUT",
            "/api/settings",
            {"llm": {"base_url": fake.url, "api_key": secret, "model": "fake-model"}},
        )
        expect_status(saved, 200, "保存假 LLM 设置")
        resp = backend.json(
            "POST",
            "/api/settings/test",
            {"llm": {"base_url": fake.url, "api_key": "", "model": "fake-model"}},
        )
        ensure(resp.json["ok"] is True, f"api_key 空字符串应沿用保存密钥：{resp.json}")
        ensure(fake.last_auth == f"Bearer {secret}", "测试接口空 api_key 应使用保存密钥而非清空")

        # 省略字段全部沿用当前保存配置
        fake.reset_calls()
        resp = backend.json("POST", "/api/settings/test", {})
        ensure(resp.json["ok"] is True and fake.models_calls == 1, "空 body 应沿用已保存配置")
        # 无效参数类型 -> 仍 HTTP 200 ok:false
        resp = backend.json("POST", "/api/settings/test", {"llm": "bad"})
        ensure(resp.status == 200 and resp.json["ok"] is False, "测试接口非法 llm 类型仍应 200 ok:false")
    finally:
        backend.stop()
        fake.stop()


def test_chat_llm_stream_nonstream_and_errors() -> None:
    fake = FakeLLM()
    backend = Backend("chat_llm", seed=True)
    try:
        secret = "sk-test-secret-123456"
        saved = backend.json(
            "PUT",
            "/api/settings",
            {"llm": {"base_url": fake.url, "api_key": secret, "model": "fake-model", "temperature": 0.3}},
        )
        expect_status(saved, 200, "保存假 LLM 配置")
        health = backend.json("GET", "/api/health").json
        ensure(health["mode"] == "llm" and health["model"] == "fake-model" and health["llm_configured"] is True, f"配置 LLM 后 health 应为 llm 模式：{health}")

        # 非流式：后端内部向假服务发 stream=true，再聚合成 JSON
        long_history_text = "历史内容" * 700  # 2100 字，应截断到 2000
        history = [
            {"role": "user", "content": "第一轮用户问题"},
            {"role": "assistant", "content": "第一轮助手回答"},
            {"role": "system", "content": "不应发送"},
            {"role": "user", "content": "第二轮用户问题"},
            {"role": "assistant", "content": long_history_text},
            {"role": "tool", "content": "不应发送工具"},
            {"role": "user", "content": "第三轮用户问题"},
            {"role": "assistant", "content": "第三轮助手回答"},
            {"role": "user", "content": "第四轮用户问题"},
            {"role": "assistant", "content": "第四轮助手回答"},
        ]
        fake.reset_calls()
        fake.chat_mode = "sse"
        nonstream = backend.json(
            "POST",
            "/api/chat",
            {"kb_id": "kb_default", "question": "年假有几天", "stream": False, "top_k": 3, "history": history},
        )
        expect_status(nonstream, 200, "LLM 非流式问答")
        data = nonstream.json
        ensure(data["mode"] == "llm" and data["model"] == "fake-model" and data["no_result"] is False, "LLM 非流式 mode/model/no_result 错误")
        ensure(data["answer"] == "根据参考资料，员工入职满一年后享有带薪年假 5 天 [1]。", f"LLM 非流式答案应聚合 delta：{data['answer']}")
        ensure(data["citations"] and data["citations"][0]["doc_title"] == "企业知识库落地实践笔记", "LLM 模式 citations 应来自检索结果")
        ensure(isinstance(data["elapsed_ms"], int) and data["elapsed_ms"] >= 0, "LLM 非流式 elapsed_ms 不正确")
        ensure(secret not in nonstream.text, "LLM 响应不应回显 key")
        ensure(fake.chat_calls == 1 and fake.last_auth == f"Bearer {secret}", "LLM 非流式应调用一次 chat 并带 Bearer key")
        req = fake.requests[-1]
        ensure(req["model"] == "fake-model" and req["temperature"] == 0.3 and req["stream"] is True, f"发往 LLM 的请求参数不符：{ {k:req[k] for k in ('model','temperature','stream')} }")
        messages = req["messages"]
        ensure(messages[0]["role"] == "system", "第一条消息应为 system")
        system = messages[0]["content"]
        for phrase in ("你是知渊知识库问答助手", "只依据【参考资料】回答", "[n]", "不得编造", "输出 Markdown"):
            ensure(phrase in system, f"system prompt 缺少：{phrase}")
        # 历史只保留最近 6 条合法 user/assistant；超长 content 截断到 2000
        expected_history = [
            {"role": "user", "content": "第二轮用户问题"},
            {"role": "assistant", "content": long_history_text[:2000]},
            {"role": "user", "content": "第三轮用户问题"},
            {"role": "assistant", "content": "第三轮助手回答"},
            {"role": "user", "content": "第四轮用户问题"},
            {"role": "assistant", "content": "第四轮助手回答"},
        ]
        ensure(
            messages[1:-1] == expected_history,
            f"history 清洗/截断不正确：{[(m['role'], len(m['content'])) for m in messages[1:-1]]}",
        )
        ensure(len(messages[1:-1]) == 6, "history 应只发送最近 6 条")
        ensure(all(m["role"] in ("user", "assistant") for m in messages[1:-1]), "history 角色应仅 user/assistant")
        ensure(all(len(m["content"]) <= 2000 for m in messages[2:]), "history 每条的 content 应截断至 2000 字")
        last_user = messages[-1]
        ensure(last_user["role"] == "user", "最后一条消息应为当前 user")
        prompt = last_user["content"]
        for phrase in ("【参考资料】", "[1] 来源：《企业知识库落地实践笔记》", "小节：", "【问题】", "年假有几天"):
            ensure(phrase in prompt, f"当前 user prompt 缺少：{phrase}；实际开头={prompt[:100]!r}")
        # 截断后的长历史具体应保留（message[2] 是 6 条中的第二条，即长历史）
        if len(messages) >= 3:
            ensure(not any("system" == m["role"] or "tool" == m["role"] for m in messages[1:-1]), "system/tool 历史不应发送给 LLM")

        # 流式 LLM 正常
        fake.reset_calls()
        fake.chat_mode = "sse"
        streamed = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "top_k": 2, "stream": True})
        expect_status(streamed, 200, "LLM 流式问答")
        ensure("text/event-stream" in streamed.headers.get("content-type", "") and streamed.headers.get("cache-control") == "no-cache" and streamed.headers.get("x-accel-buffering") == "no", "LLM SSE 响应头不正确")
        events = parse_sse(streamed.raw)
        names = [name for name, _ in events]
        ensure(names[0] == "meta" and names[-1] == "done" and "error" not in names, f"LLM SSE 顺序错误：{names}")
        ensure(names[1:-1] and all(name == "delta" for name in names[1:-1]), f"LLM SSE 中间应全是 delta：{names}")
        meta = events[0][1]
        ensure(meta["mode"] == "llm" and meta["model"] == "fake-model" and meta["no_result"] is False and 1 <= len(meta["citations"]) <= 2, f"LLM SSE meta 错误：{meta}")
        deltas = [data["text"] for name, data in events if name == "delta"]
        ensure(all(deltas), "LLM delta 不应为空")
        ensure("".join(deltas) == "根据参考资料，员工入职满一年后享有带薪年假 5 天 [1]。", f"LLM 流式拼接答案不符：{deltas}")
        ensure(len(deltas) >= 2, "假服务发送 2 个 chunk，后端应分块转发")
        ensure(fake.chat_calls == 1 and fake.requests[-1]["stream"] is True, "LLM 流式应发送 stream:true")

        # 兼容服务端忽略 stream 返回普通 JSON
        fake.reset_calls()
        fake.chat_mode = "json"
        json_stream = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": True})
        expect_status(json_stream, 200, "LLM 流式兼容 JSON 响应")
        js_events = parse_sse(json_stream.raw)
        js_names = [name for name, _ in js_events]
        ensure(js_names[0] == "meta" and js_names[-1] == "done" and "error" not in js_names, f"兼容 JSON 流事件顺序错误：{js_names}")
        js_text = "".join(data["text"] for name, data in js_events if name == "delta")
        ensure(js_text == "兼容非流式响应 [1]。" and len([1 for name, _ in js_events if name == "delta"]) == 1, f"兼容 JSON 应作为一个 delta 发送：{js_events}")
        ensure(all(1 <= int(num) <= len(js_events[0][1]["citations"]) for num in re.findall(r"\[(\d+)\]", js_text)), "兼容 JSON 响应引用编号应在 citations 范围内")

        # 无检索结果：即使 LLM 已配置也不得调用大模型
        fake.reset_calls()
        fake.chat_mode = "sse"
        for stream_flag in (False, True):
            no = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "今天天气怎么样", "stream": stream_flag})
            expect_status(no, 200, f"LLM 模式无答案 stream={stream_flag}")
            if stream_flag:
                no_events = parse_sse(no.raw)
                no_meta = no_events[0][1]
                no_text = "".join(data["text"] for name, data in no_events if name == "delta")
                ensure(no_meta["mode"] == "llm" and no_meta["model"] == "fake-model" and no_meta["no_result"] is True and no_meta["citations"] == [], f"LLM 模式无答案 SSE meta 错误：{no_meta}")
                ensure("没有找到" in no_text and no_events[-1][0] == "done" and "error" not in [name for name, _ in no_events], "LLM 模式无答案 SSE 应发固定文案并 done")
            else:
                no_data = no.json
                ensure(no_data["mode"] == "llm" and no_data["model"] == "fake-model" and no_data["no_result"] is True and no_data["citations"] == [], f"LLM 模式无答案 JSON 错误：{no_data}")
                ensure("没有找到" in no_data["answer"] and "默认知识库" in no_data["answer"], "LLM 模式无答案应返回固定文案")
        ensure(fake.chat_calls == 0, "无检索结果时无论是否配置 LLM 都不应调用大模型")

        # 上游 HTTP 500：非流式 502 JSON；流式 meta→error（无 done、无 delta）
        fake.reset_calls()
        fake.chat_mode = "http500"
        failed = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": False})
        err = expect_error(failed, 502, "upstream_error", "LLM 非流式上游错误")
        ensure("HTTP 500" in err["message"] and "模拟上游故障" in err["message"], f"上游错误应映射为可读信息：{err}")
        ensure(secret not in failed.text, "上游错误信息不得泄露 API Key")
        ensure(len(err["message"]) <= 800, "错误信息应截断上游详情（约 300 字）")
        stream_failed = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": True})
        expect_status(stream_failed, 200, "LLM 流式上游 HTTP 错误仍先建立 SSE")
        sf_events = parse_sse(stream_failed.raw)
        sf_names = [name for name, _ in sf_events]
        ensure(sf_names[0] == "meta" and sf_names[-1] == "error" and "done" not in sf_names and "delta" not in sf_names, f"流式上游 HTTP 错误应 meta→error 后结束且无 done：{sf_names}")
        ensure("HTTP 500" in sf_events[-1][1]["message"] and "模拟上游故障" in sf_events[-1][1]["message"], f"流式 error.message 不可读：{sf_events[-1][1]}")
        ensure(secret not in stream_failed.text, "流式错误事件不得泄露 API Key")

        # 流中途上游错误：meta → delta → error，无 done
        fake.reset_calls()
        fake.chat_mode = "sse_error"
        mid = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": True})
        expect_status(mid, 200, "LLM 流中途错误")
        mid_events = parse_sse(mid.raw)
        mid_names = [name for name, _ in mid_events]
        ensure(mid_names[0] == "meta" and mid_names[-1] == "error" and "delta" in mid_names and "done" not in mid_names, f"流中途错误应为 meta→delta→error 且无 done：{mid_names}")
        ensure("模拟上游中断" in mid_events[-1][1]["message"], f"流中途错误信息不符：{mid_events[-1][1]}")
        ensure(secret not in mid.text, "流中途错误不得泄露 key")
        mid_nonstream = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": False})
        err_mid = expect_error(mid_nonstream, 502, "upstream_error", "流中途错误在非流式请求下")
        ensure("模拟上游中断" in err_mid["message"], "非流式应返回同一错误信息")

        # 空 SSE（无任何有效 delta）：作为错误处理
        fake.chat_mode = "sse_empty"
        empty_stream = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": True})
        empty_events = parse_sse(empty_stream.raw)
        ensure([name for name, _ in empty_events] == ["meta", "error"], f"空 SSE 应 meta→error：{[name for name,_ in empty_events]}")
        ensure("未返回有效回答" in empty_events[-1][1]["message"], "空 SSE 错误信息应可读")
        empty_nonstream = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": False})
        expect_error(empty_nonstream, 502, "upstream_error", "空 SSE 非流式")

        # 401 映射为上游错误；服务仍存活
        fake.chat_mode = "http401"
        auth_fail = backend.json("POST", "/api/chat", {"kb_id": "kb_default", "question": "年假有几天", "stream": False})
        err_auth = expect_error(auth_fail, 502, "upstream_error", "上游 401")
        ensure("认证失败" in err_auth["message"] and "401" in err_auth["message"], f"401 应为可读认证失败：{err_auth}")
        ensure(secret not in auth_fail.text, "401 响应不得泄露 key")
        ensure(backend.json("GET", "/api/health").status == 200, "上游失败后服务应继续存活")
        ensure(backend.json("GET", "/api/health").json["mode"] == "llm", "上游失败不应改变配置模式")
    finally:
        backend.stop()
        fake.stop()


# ---------------------------------------------------------------------------
# 9. 错误路径、请求体上限、静态托管与 CLI
# ---------------------------------------------------------------------------


def test_error_paths_limits_static_and_cli() -> None:
    backend = Backend("errors_http", seed=True)
    static_backend = None
    try:
        # 404
        not_found_cases = [
            ("GET", "/api/kbs/kb_missing/documents", None),
            ("PATCH", "/api/kbs/kb_missing", {"name": "x"}),
            ("DELETE", "/api/kbs/kb_missing", None),
            ("POST", "/api/kbs/kb_missing/documents/text", {"title": "x", "content": "y"}),
            ("POST", "/api/kbs/kb_missing/reindex", {}),
            ("POST", "/api/search", {"kb_id": "kb_missing", "query": "RAG"}),
            ("POST", "/api/chat", {"kb_id": "kb_missing", "question": "RAG", "stream": False}),
            ("GET", "/api/documents/doc_missing", None),
            ("GET", "/api/documents/doc_missing/chunks", None),
            ("DELETE", "/api/documents/doc_missing", None),
            ("GET", "/api/not-a-route", None),
            ("POST", "/api/not-a-route", {}),
            ("GET", "/api", None),
        ]
        for method, path, body in not_found_cases:
            resp = backend.json(method, path, body) if body is not None else backend.json(method, path)
            expect_error(resp, 404, "not_found", f"{method} {path}")
            ensure("application/json" in resp.headers.get("content-type", ""), f"{method} {path} 404 应为 JSON")

        # 405
        method_cases = [
            ("POST", "/api/health", {}),
            ("DELETE", "/api/kbs", None),
            ("POST", "/api/kbs/kb_default", {}),
            ("GET", "/api/chat", None),
            ("PUT", "/api/kbs/kb_default/documents", {}),
            ("GET", "/api/search", None),
            ("DELETE", "/api/settings", None),
            ("GET", "/api/settings/test", None),
            ("OPTIONS", "/api/kbs", None),
        ]
        for method, path, body in method_cases:
            resp = backend.json(method, path, body) if body is not None else backend.json(method, path)
            expect_error(resp, 405, "method_not_allowed", f"{method} {path}")
            ensure("allow" in resp.headers, f"{method} {path} 405 应带 Allow 头")

        # 非法 JSON / Content-Type
        expect_error(backend.request("POST", "/api/kbs", body=b"{not valid json", headers={"Content-Type": "application/json"}), 400, "bad_request", "非法 JSON")
        expect_error(backend.request("POST", "/api/kbs", body=b"", headers={"Content-Type": "application/json", "Content-Length": "0"}), 400, "bad_request", "空 JSON body")
        expect_error(backend.json("POST", "/api/kbs", [1, 2, 3]), 400, "bad_request", "JSON 数组")
        expect_error(backend.request("POST", "/api/kbs", body=b"null", headers={"Content-Type": "application/json"}), 400, "bad_request", "JSON null")
        expect_error(backend.request("POST", "/api/kbs", body=b'{"name":"x"}', headers={"Content-Type": "text/plain"}), 415, "unsupported_media_type", "非 JSON Content-Type")
        expect_error(backend.request("POST", "/api/kbs", body=b'{"name":"x"}'), 415, "unsupported_media_type", "缺少 Content-Type")
        # 空内容 / 缺字段
        expect_error(backend.json("POST", "/api/kbs/kb_default/documents/text", {"title": "空文本", "content": "   "}), 400, "bad_request", "paste 空内容")
        expect_error(backend.json("POST", "/api/kbs/kb_default/documents/text", {"title": "", "content": "x"}), 400, "bad_request", "paste 空标题")

        # multipart 错误
        bad_ct, bad_body = make_multipart([], fields={"note": "no file"})
        expect_error(backend.request("POST", "/api/kbs/kb_default/documents/upload", body=bad_body, headers={"Content-Type": bad_ct}), 400, "bad_request", "multipart 无文件")
        expect_error(backend.request("POST", "/api/kbs/kb_default/documents/upload", body=b"{}", headers={"Content-Type": "application/json"}), 400, "bad_request", "上传接口 Content-Type 非 multipart")
        expect_error(backend.request("POST", "/api/kbs/kb_default/documents/upload", body=b"x", headers={"Content-Type": "multipart/form-data"}), 400, "bad_request", "multipart 缺 boundary")
        all_fail = backend.upload("kb_default", [("bad.exe", b"MZ")])
        err = expect_error(all_fail, 422, "unprocessable", "上传不支持扩展名")
        ensure(err.get("details", [{}])[0].get("filename") == "bad.exe", "422 details filename 不对")
        ensure(backend.upload("kb_default", [("bad.txt", b"")]).status == 422, "上传空文本全部失败应 422")

        # 单文件 >20MB：413 payload_too_large（请求仍 <60MB）
        oversized_file = b"a" * (20 * 1024 * 1024 + 1)
        big_ct, big_body = make_multipart([("too_big.txt", oversized_file)])
        big_resp = backend.request("POST", "/api/kbs/kb_default/documents/upload", body=big_body, headers={"Content-Type": big_ct}, timeout=90)
        expect_error(big_resp, 413, "payload_too_large", "单文件超过 20MB")

        # JSON >5MB（用 raw socket 只发头，验证服务器在读取前直接 413）
        request_headers = (
            f"POST /api/search HTTP/1.1\r\nHost: 127.0.0.1:{backend.port}\r\n"
            "Content-Type: application/json\r\n"
            f"Content-Length: {5 * 1024 * 1024 + 1}\r\nConnection: close\r\n\r\n"
        ).encode("ascii")
        json_big = raw_http(backend.port, request_headers)
        expect_error(json_big, 413, "payload_too_large", "JSON 请求体 >5MB")
        # 上传请求体 >60MB
        upload_headers = (
            f"POST /api/kbs/kb_default/documents/upload HTTP/1.1\r\nHost: 127.0.0.1:{backend.port}\r\n"
            "Content-Type: multipart/form-data; boundary=xyz\r\n"
            f"Content-Length: {60 * 1024 * 1024 + 1}\r\nConnection: close\r\n\r\n"
        ).encode("ascii")
        upload_big = raw_http(backend.port, upload_headers)
        expect_error(upload_big, 413, "payload_too_large", "上传请求体 >60MB")
        ensure(backend.json("GET", "/api/health").status == 200, "经历各类错误后服务应继续存活")

        # 未预期异常：返回 JSON internal_error、不退出；请求后恢复
        original_health = backend.server.service.health
        backend.server.service.health = lambda: (_ for _ in ()).throw(RuntimeError("intentional test failure"))
        try:
            boom = backend.json("GET", "/api/health")
            expect_error(boom, 500, "internal_error", "未预期异常应返回 JSON 500")
        finally:
            backend.server.service.health = original_health
        alive = backend.json("GET", "/api/health")
        ensure(alive.status == 200 and alive.json["status"] == "ok", "500 错误后服务应继续处理请求")

        # 静态托管：在临时租户项目里准备 frontend
        static_project = TMP_ROOT / "cases" / "static_project"
        frontend = static_project / "frontend"
        (frontend / "assets").mkdir(parents=True, exist_ok=True)
        (frontend / "index.html").write_text("<!doctype html><html><body><div id='app'>知渊静态测试</div></body></html>", encoding="utf-8")
        (frontend / "styles.css").write_text("body{color:#123456}", encoding="utf-8")
        (frontend / "app.js").write_text("console.log('zhiyuan');", encoding="utf-8")
        (frontend / "favicon.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")
        (frontend / "assets" / "chunk.js").write_text("export const x = 1;", encoding="utf-8")
        (static_project / "secret.txt").write_text("TOP SECRET OUTSIDE FRONTEND", encoding="utf-8")
        static_backend = Backend(
            "static_http",
            seed=False,
            data_dir=TMP_ROOT / "cases" / "static_http" / "data",
            project_dir=static_project,
        )
        root = expect_status(static_backend.request("GET", "/"), 200, "静态首页")
        ensure(root.headers.get("content-type", "").startswith("text/html") and "知渊静态测试" in root.text, "GET / 应返回 frontend/index.html")
        css = expect_status(static_backend.request("GET", "/styles.css"), 200, "静态 CSS")
        ensure(css.headers.get("content-type", "").startswith("text/css") and "#123456" in css.text, "CSS MIME 或内容错误")
        js = expect_status(static_backend.request("GET", "/app.js"), 200, "静态 JS")
        ensure(js.headers.get("content-type", "") == "text/javascript; charset=utf-8" and "zhiyuan" in js.text, "JS MIME 应为 text/javascript; charset=utf-8")
        svg = expect_status(static_backend.request("GET", "/favicon.svg"), 200, "静态 SVG")
        ensure(svg.headers.get("content-type", "").startswith("image/svg+xml"), "SVG MIME 错误")
        nested = expect_status(static_backend.request("GET", "/assets/chunk.js"), 200, "静态子目录 JS")
        ensure("export const x" in nested.text, "子目录静态资源内容错误")
        spa = expect_status(static_backend.request("GET", "/some/spa/route"), 200, "SPA 路由回落")
        ensure("知渊静态测试" in spa.text, "无扩展名未知路径应回落 index.html")
        missing = expect_status(static_backend.request("GET", "/missing.js"), 404, "未知静态 JS")
        ensure("知渊静态测试" not in missing.text, "带扩展名缺失文件不应回落 index.html")
        for traversal in ("/%2e%2e/secret.txt", "/..%2fsecret.txt", "/%2e%2e%2fsecret.txt", "/assets/..%2f..%2fsecret.txt"):
            blocked = static_backend.request("GET", traversal)
            ensure(blocked.status == 404 and "TOP SECRET" not in blocked.text, f"路径穿越必须被阻止：{traversal} -> {blocked.status}")
        head = static_backend.request("HEAD", "/")
        ensure(head.status == 200 and head.raw == b"" and head.headers.get("content-type", "").startswith("text/html"), "HEAD / 应返回头且空 body")
        ensure(head.headers.get("content-length") == str(len((frontend / "index.html").read_bytes())), "HEAD Content-Length 应等于文件大小")
        ensure(static_backend.json("GET", "/api/not-a-route").status == 404, "静态服务下未知 API 仍应 JSON 404")

        # CLI 从任意 cwd 启动（--no-seed），验证 health 后立即终止
        cli_cwd = TMP_ROOT / "cases" / "cli_cwd"
        cli_cwd.mkdir(parents=True, exist_ok=True)
        cli_data = TMP_ROOT / "cases" / "cli_data"
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            cli_port = probe.getsockname()[1]
        cmd = [
            sys.executable,
            str(PROJECT_ROOT / "app" / "server.py"),
            "--host",
            "127.0.0.1",
            "--port",
            str(cli_port),
            "--data-dir",
            str(cli_data),
            "--no-seed",
        ]
        proc = subprocess.Popen(
            cmd,
            cwd=str(cli_cwd),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        try:
            health = None
            deadline = time.time() + 15
            while time.time() < deadline:
                if proc.poll() is not None:
                    out, err = proc.communicate(timeout=3)
                    raise AssertionError(f"CLI 启动进程提前退出：code={proc.returncode}\nstdout={out}\nstderr={err}")
                try:
                    conn = http.client.HTTPConnection("127.0.0.1", cli_port, timeout=1)
                    conn.request("GET", "/api/health")
                    response = conn.getresponse()
                    raw = response.read()
                    conn.close()
                    if response.status == 200:
                        health = json.loads(raw.decode("utf-8"))
                        break
                except OSError:
                    time.sleep(0.15)
            ensure(health is not None and health.get("status") == "ok", "CLI 启动后 health 未就绪")
            conn = http.client.HTTPConnection("127.0.0.1", cli_port, timeout=3)
            conn.request("GET", "/api/kbs")
            response = conn.getresponse()
            kbs = json.loads(response.read().decode("utf-8"))["items"]
            conn.close()
            ensure(len(kbs) == 1 and kbs[0]["id"] == "kb_default" and kbs[0]["doc_count"] == 0, "CLI --no-seed 应创建空默认库")
            ensure(cli_data.joinpath("kb.sqlite3").is_file(), "CLI --data-dir 应指向指定临时目录")
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()
        ensure(proc.poll() is not None, "CLI 临时进程应已终止")
    finally:
        backend.stop()
        if static_backend is not None:
            static_backend.stop()


# ---------------------------------------------------------------------------
# 测试运行器
# ---------------------------------------------------------------------------


TESTS = [
    ("health、默认库、3 篇种子与 --no-seed", test_health_seed_and_no_seed),
    ("知识库 CRUD、重名/长度校验与删除最后一个库", test_kb_crud_and_validation),
    ("切块器单元测试：参数、标题路径、代码块/表格、重叠与硬切", test_chunker_unit),
    ("粘贴导入与参数校验", test_paste_import_and_invalid_inputs),
    ("多格式上传解析：DOCX/HTML/PDF/JSON/MD 与错误隔离", test_multiformat_upload_and_parsers),
    ("检索质量、停用词、无关问题过滤与 top_k", test_search_quality_and_stopwords),
    ("删除文档/知识库后的 FTS 与原件清理", test_delete_cleanup_and_last_kb_fallback),
    ("设置校验、top_k 生效与 reindex 重建索引", test_settings_topk_and_reindex),
    ("设置脱敏、持久化、环境变量优先级", test_settings_masking_persistence_and_env),
    ("抽取式问答：非流式、SSE 顺序、无答案与历史字段", test_chat_extractive_nonstream_and_stream),
    ("假 LLM 服务：test_connection 成功/失败/fallback", test_fake_llm_connection),
    ("LLM 模式：非流式、流式、兼容 JSON、无答案不调用与错误事件", test_chat_llm_stream_nonstream_and_errors),
    ("错误路径、413 上限、静态托管与任意 cwd CLI 启动", test_error_paths_limits_static_and_cli),
]


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError, OSError):
        pass
    passed = 0
    failed = 0
    failure_names: list[str] = []
    print(f"知渊后端测试开始，临时数据根目录：{TMP_ROOT}", flush=True)
    for name, func in TESTS:
        started = time.perf_counter()
        try:
            func()
        except Exception as exc:  # noqa: BLE001
            failed += 1
            failure_names.append(name)
            elapsed = time.perf_counter() - started
            print(f"[FAIL] {name} ({elapsed:.2f}s)：{type(exc).__name__}: {exc}", flush=True)
            traceback.print_exc()
        else:
            passed += 1
            elapsed = time.perf_counter() - started
            print(f"[PASS] {name} ({elapsed:.2f}s)", flush=True)
    summary = {
        "passed": passed,
        "failed": failed,
        "total": len(TESTS),
        "failures": failure_names,
        "tmp_root": str(TMP_ROOT),
        "finished_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    summary_path = TMP_ROOT / "test_summary.json"
    summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print("=" * 72, flush=True)
    print(f"汇总：PASS {passed} / FAIL {failed} / 总计 {len(TESTS)}", flush=True)
    print(f"临时数据根目录（保留）：{TMP_ROOT}", flush=True)
    print(f"汇总文件：{summary_path}", flush=True)
    if failure_names:
        print("失败项：" + "；".join(failure_names), flush=True)
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
