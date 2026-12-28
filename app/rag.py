"""导入管线、知识库/文档服务与问答编排。"""

from __future__ import annotations

import copy
import json
import logging
import os
import re
import time
import urllib.parse
from pathlib import Path
from typing import Any, Iterator

from .chunker import chunk_text
from .config import VERSION, ConfigManager
from .db import Database, new_id, utc_now
from .llm import LLMClient, LLMError
from .parsers import (
    ParseError,
    UnsupportedTypeError,
    derive_title,
    extension_of,
    normalize_filename,
    normalize_plain_text,
    parse_bytes,
)
from .retriever import (
    _clean_phrase,
    _term_in_tokens,
    index_tokens,
    invalidate_kb_cache,
    search_chunks,
    tokenize,
    tokenize_query,
)

logger = logging.getLogger("zhiyuan.rag")

SYSTEM_PROMPT = (
    "你是知渊知识库问答助手。只依据【参考资料】回答；在相关句子末尾用 [n] 标注引用编号；"
    "资料不足时明确说明知识库中未找到足够信息，不得编造或使用外部知识；"
    "使用与问题相同的语言；输出 Markdown。"
)

NO_RESULT_TEMPLATE = (
    "在「{kb_name}」中没有找到与这个问题足够相关的内容。"
    "可以尝试换一种问法、确认文档已导入当前知识库，或在设置中降低相关度阈值。"
)

MAX_JSON_BODY = 5 * 1024 * 1024
MAX_UPLOAD_BODY = 60 * 1024 * 1024
MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_PASTE_CHARS = 2_000_000
MAX_QUERY_CHARS = 2000


class ApiError(Exception):
    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        details: list[dict[str, Any]] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details

    def payload(self) -> dict[str, Any]:
        error: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details is not None:
            error["details"] = self.details
        return {"error": error}


def _bad(message: str) -> ApiError:
    return ApiError(400, "bad_request", message)


def _not_found(message: str) -> ApiError:
    return ApiError(404, "not_found", message)


def clamp_top_k(value: int) -> int:
    return max(1, min(10, int(value)))


def _clean_history(history: Any) -> list[dict[str, str]]:
    if history is None:
        return []
    if not isinstance(history, list):
        raise _bad("history 必须是数组")
    cleaned: list[dict[str, str]] = []
    for item in history:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str):
            continue
        if not content.strip():
            continue
        cleaned.append({"role": role, "content": content[:2000]})
    return cleaned[-6:]


def _validate_query_text(value: Any, field_label: str) -> str:
    if not isinstance(value, str):
        raise _bad(f"{field_label} 必须是字符串")
    text = value.strip()
    if not text:
        raise _bad(f"{field_label} 不能为空")
    if len(text) > MAX_QUERY_CHARS:
        raise _bad(f"{field_label} 不能超过 {MAX_QUERY_CHARS} 个字符")
    return text


def _validate_top_k(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise _bad("top_k 必须是整数")
    return clamp_top_k(value)


def _slice_for_stream(text: str, size: int = 48) -> Iterator[str]:
    for start in range(0, len(text), size):
        piece = text[start : start + size]
        if piece:
            yield piece


class RagService:
    def __init__(
        self,
        project_dir: str | os.PathLike[str] | None = None,
        data_dir: str | os.PathLike[str] | None = None,
        seed: bool = True,
        env: dict[str, str] | None = None,
    ) -> None:
        self.config = ConfigManager(project_dir=project_dir, data_dir=data_dir, env=env)
        self.project_dir = self.config.project_dir
        self.data_dir = self.config.data_dir
        self.seed_enabled = bool(seed)
        self.config.ensure_dirs()
        self.db = Database(self.config.db_path, self.config.uploads_dir)
        self.db.initialize()
        self._bootstrap()

    # ------------------------------------------------------------------
    # 初始化与种子
    # ------------------------------------------------------------------

    def _bootstrap(self) -> None:
        created_default = False
        with self.db.lock:
            conn = self.db.connect()
            try:
                count = conn.execute("SELECT COUNT(*) FROM kbs").fetchone()[0]
                if count == 0:
                    self._insert_default_kb(conn)
                    conn.commit()
                    created_default = True
            finally:
                conn.close()
        if created_default:
            self._seed_default()

    def _insert_default_kb(self, conn) -> None:
        now = utc_now()
        conn.execute(
            """
            INSERT OR IGNORE INTO kbs (id, name, description, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                "kb_default",
                "默认知识库",
                "开箱即用的示例知识库，可自由增删",
                now,
                now,
            ),
        )

    def _seed_default(self) -> None:
        if not self.seed_enabled:
            return
        samples_dir = self.config.samples_dir
        if not samples_dir.is_dir():
            return
        files = sorted(
            (
                path
                for path in samples_dir.iterdir()
                if path.is_file() and path.suffix.lower() == ".md"
            ),
            key=lambda path: path.name,
        )
        for path in files:
            try:
                self.import_bytes("kb_default", path.name, path.read_bytes())
            except Exception as exc:  # 单个种子失败不影响启动
                logger.warning("示例文档导入失败 %s：%s", path.name, exc)

    # ------------------------------------------------------------------
    # 通用辅助
    # ------------------------------------------------------------------

    @staticmethod
    def _kb_dict(row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "name": row["name"],
            "description": row["description"],
            "doc_count": int(row["doc_count"]),
            "chunk_count": int(row["chunk_count"]),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _doc_dict(row, include_content: bool = False) -> dict[str, Any]:
        item: dict[str, Any] = {
            "id": row["id"],
            "kb_id": row["kb_id"],
            "title": row["title"],
            "filename": row["filename"],
            "source_type": row["source_type"],
            "size_bytes": int(row["size_bytes"]),
            "char_count": int(row["char_count"]),
            "chunk_count": int(row["chunk_count"]),
            "status": row["status"],
            "error": row["error"],
            "created_at": row["created_at"],
        }
        if include_content:
            item["content"] = row["content"]
        return item

    def _get_kb(self, conn, kb_id: str):
        row = conn.execute("SELECT * FROM kbs WHERE id = ?", (kb_id,)).fetchone()
        if row is None:
            raise _not_found("知识库不存在")
        return row

    def ensure_kb_exists(self, kb_id: str) -> None:
        conn = self.db.connect()
        try:
            self._get_kb(conn, kb_id)
        finally:
            conn.close()

    def _kb_with_counts(self, kb_id: str) -> dict[str, Any]:
        conn = self.db.connect()
        try:
            row = conn.execute(
                """
                SELECT k.*,
                       (SELECT COUNT(*) FROM documents d WHERE d.kb_id = k.id) AS doc_count,
                       (SELECT COUNT(*) FROM chunks c WHERE c.kb_id = k.id) AS chunk_count
                FROM kbs k WHERE k.id = ?
                """,
                (kb_id,),
            ).fetchone()
            if row is None:
                raise _not_found("知识库不存在")
            return self._kb_dict(row)
        finally:
            conn.close()

    def _upload_path(self, doc_id: str, filename: str) -> Path:
        suffix = extension_of(filename)
        return self.config.uploads_dir / f"{doc_id}{suffix}"

    def _remove_upload(self, doc_id: str, filename: str) -> None:
        path = self._upload_path(doc_id, filename)
        try:
            if path.is_file():
                path.unlink()
        except OSError as exc:
            logger.warning("删除上传文件失败 %s：%s", path, exc)

    # ------------------------------------------------------------------
    # 知识库 CRUD
    # ------------------------------------------------------------------

    def list_kbs(self) -> dict[str, Any]:
        conn = self.db.connect()
        try:
            rows = conn.execute(
                """
                SELECT k.*,
                       (SELECT COUNT(*) FROM documents d WHERE d.kb_id = k.id) AS doc_count,
                       (SELECT COUNT(*) FROM chunks c WHERE c.kb_id = k.id) AS chunk_count
                FROM kbs k
                ORDER BY CASE WHEN k.id = 'kb_default' THEN 0 ELSE 1 END,
                         k.created_at ASC, k.rowid ASC
                """
            ).fetchall()
            return {"items": [self._kb_dict(row) for row in rows]}
        finally:
            conn.close()

    @staticmethod
    def _validate_kb_name(value: Any) -> str:
        if not isinstance(value, str):
            raise _bad("知识库名称必须是非空字符串")
        name = value.strip()
        if not 1 <= len(name) <= 60:
            raise _bad("知识库名称长度需为 1–60 个字符")
        return name

    @staticmethod
    def _validate_description(value: Any) -> str:
        if value is None:
            return ""
        if not isinstance(value, str):
            raise _bad("知识库简介必须是字符串")
        return value.strip()

    def create_kb(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise _bad("请求体必须是 JSON 对象")
        name = self._validate_kb_name(payload.get("name"))
        description = self._validate_description(payload.get("description", ""))
        with self.db.lock:
            conn = self.db.connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                duplicate = conn.execute(
                    "SELECT 1 FROM kbs WHERE name = ?", (name,)
                ).fetchone()
                if duplicate is not None:
                    raise ApiError(409, "conflict", "已存在同名知识库")
                kb_id = new_id("kb")
                now = utc_now()
                conn.execute(
                    "INSERT INTO kbs (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                    (kb_id, name, description, now, now),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        return {
            "kb": {
                "id": kb_id,
                "name": name,
                "description": description,
                "doc_count": 0,
                "chunk_count": 0,
                "created_at": now,
                "updated_at": now,
            }
        }

    def update_kb(self, kb_id: str, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise _bad("请求体必须是 JSON 对象")
        has_name = "name" in payload
        has_desc = "description" in payload
        new_name = self._validate_kb_name(payload["name"]) if has_name else None
        new_desc = self._validate_description(payload["description"]) if has_desc else None
        with self.db.lock:
            conn = self.db.connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                row = self._get_kb(conn, kb_id)
                name = new_name if has_name else row["name"]
                description = new_desc if has_desc else row["description"]
                if new_name is not None and new_name != row["name"]:
                    duplicate = conn.execute(
                        "SELECT 1 FROM kbs WHERE name = ? AND id <> ?", (new_name, kb_id)
                    ).fetchone()
                    if duplicate is not None:
                        raise ApiError(409, "conflict", "已存在同名知识库")
                now = utc_now()
                conn.execute(
                    "UPDATE kbs SET name = ?, description = ?, updated_at = ? WHERE id = ?",
                    (name, description, now, kb_id),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        return {"kb": self._kb_with_counts(kb_id)}

    def delete_kb(self, kb_id: str) -> dict[str, Any]:
        files_to_remove: list[tuple[str, str]] = []
        fallback: str | None = None
        with self.db.lock:
            conn = self.db.connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                self._get_kb(conn, kb_id)
                docs = conn.execute(
                    "SELECT id, filename FROM documents WHERE kb_id = ?", (kb_id,)
                ).fetchall()
                files_to_remove = [(row["id"], row["filename"]) for row in docs]
                conn.execute(
                    "DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE kb_id = ?)",
                    (kb_id,),
                )
                conn.execute("DELETE FROM chunks WHERE kb_id = ?", (kb_id,))
                conn.execute("DELETE FROM documents WHERE kb_id = ?", (kb_id,))
                conn.execute("DELETE FROM kbs WHERE id = ?", (kb_id,))
                remaining = conn.execute("SELECT COUNT(*) FROM kbs").fetchone()[0]
                if remaining == 0:
                    self._insert_default_kb(conn)
                    fallback = "kb_default"
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        for doc_id, filename in files_to_remove:
            self._remove_upload(doc_id, filename)
        invalidate_kb_cache(kb_id, self.db.path)
        if fallback is not None:
            self._seed_default()
        result: dict[str, Any] = {"ok": True}
        if fallback is not None:
            result["fallback_kb_id"] = fallback
        return result

    # ------------------------------------------------------------------
    # 文档导入与 CRUD
    # ------------------------------------------------------------------

    def _store_document(
        self,
        kb_id: str,
        title: str,
        filename: str,
        source_type: str,
        size_bytes: int,
        text: str,
        upload_bytes: bytes | None,
    ) -> dict[str, Any]:
        effective = self.config.effective()
        try:
            chunks = chunk_text(
                text,
                effective["retrieval"]["chunk_size"],
                effective["retrieval"]["chunk_overlap"],
            )
        except ValueError as exc:
            raise ParseError(f"切块失败：{exc}") from exc
        doc_id = new_id("doc")
        upload_path: Path | None = None
        if upload_bytes is not None:
            upload_path = self._upload_path(doc_id, filename)
            try:
                self.config.uploads_dir.mkdir(parents=True, exist_ok=True)
                upload_path.write_bytes(upload_bytes)
            except OSError as exc:
                logger.exception("写入上传文件失败")
                raise ApiError(500, "internal_error", "保存上传文件失败") from exc
        now = utc_now()
        try:
            with self.db.lock:
                conn = self.db.connect()
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    if conn.execute("SELECT 1 FROM kbs WHERE id = ?", (kb_id,)).fetchone() is None:
                        raise _not_found("知识库不存在")
                    conn.execute(
                        """
                        INSERT INTO documents
                            (id, kb_id, title, filename, source_type, size_bytes, char_count,
                             chunk_count, status, error, content, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', NULL, ?, ?, ?)
                        """,
                        (
                            doc_id,
                            kb_id,
                            title,
                            filename,
                            source_type,
                            size_bytes,
                            len(text),
                            len(chunks),
                            text,
                            now,
                            now,
                        ),
                    )
                    for item in chunks:
                        tokens = index_tokens(item["content"], item["heading"], title)
                        cursor = conn.execute(
                            """
                            INSERT INTO chunks
                                (doc_id, kb_id, seq, heading, content, char_start, char_end, tokens)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                doc_id,
                                kb_id,
                                item["seq"],
                                item["heading"],
                                item["content"],
                                item["char_start"],
                                item["char_end"],
                                tokens,
                            ),
                        )
                        conn.execute(
                            "INSERT INTO chunks_fts (rowid, tokens) VALUES (?, ?)",
                            (cursor.lastrowid, tokens),
                        )
                    conn.execute("UPDATE kbs SET updated_at = ? WHERE id = ?", (now, kb_id))
                    conn.commit()
                except Exception:
                    conn.rollback()
                    raise
                finally:
                    conn.close()
        except Exception:
            if upload_path is not None:
                try:
                    if upload_path.is_file():
                        upload_path.unlink()
                except OSError:
                    pass
            raise
        invalidate_kb_cache(kb_id, self.db.path)
        return {
            "id": doc_id,
            "kb_id": kb_id,
            "title": title,
            "filename": filename,
            "source_type": source_type,
            "size_bytes": size_bytes,
            "char_count": len(text),
            "chunk_count": len(chunks),
            "status": "ready",
            "error": None,
            "created_at": now,
        }

    def import_bytes(self, kb_id: str, filename: str, data: bytes) -> dict[str, Any]:
        display = normalize_filename(filename)
        if not display:
            display = "未命名" + extension_of(filename)
        try:
            text, meta = parse_bytes(data, display)
            if not text.strip():
                raise ParseError("文档内容为空")
            title = derive_title(text, display)
            source_type = str(meta.get("source_type") or extension_of(display).lstrip(".") or "txt")
            return self._store_document(
                kb_id=kb_id,
                title=title,
                filename=display,
                source_type=source_type,
                size_bytes=len(data),
                text=text,
                upload_bytes=bytes(data),
            )
        except ParseError:
            raise

    def import_text(self, kb_id: str, title: Any, content: Any) -> dict[str, Any]:
        if not isinstance(title, str):
            raise _bad("title 必须是字符串")
        title = title.strip()
        if not 1 <= len(title) <= 120:
            raise _bad("title 长度需为 1–120 个字符")
        if not isinstance(content, str):
            raise _bad("content 必须是字符串")
        if len(content) > MAX_PASTE_CHARS:
            raise _bad(f"content 不能超过 {MAX_PASTE_CHARS:,} 个字符")
        text = normalize_plain_text(content)
        if not text:
            raise _bad("content 不能为空")
        document = self._store_document(
            kb_id=kb_id,
            title=title,
            filename=f"{title}.txt",
            source_type="paste",
            size_bytes=len(text.encode("utf-8")),
            text=text,
            upload_bytes=None,
        )
        return {"document": document}

    def list_documents(self, kb_id: str) -> dict[str, Any]:
        conn = self.db.connect()
        try:
            self._get_kb(conn, kb_id)
            rows = conn.execute(
                """
                SELECT id, kb_id, title, filename, source_type, size_bytes, char_count,
                       chunk_count, status, error, created_at
                FROM documents WHERE kb_id = ?
                ORDER BY created_at DESC, rowid DESC
                """,
                (kb_id,),
            ).fetchall()
            return {"items": [self._doc_dict(row) for row in rows]}
        finally:
            conn.close()

    def get_document(self, doc_id: str) -> dict[str, Any]:
        conn = self.db.connect()
        try:
            row = conn.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
            if row is None:
                raise _not_found("文档不存在")
            return {"document": self._doc_dict(row, include_content=True)}
        finally:
            conn.close()

    def get_document_chunks(self, doc_id: str) -> dict[str, Any]:
        conn = self.db.connect()
        try:
            if conn.execute("SELECT 1 FROM documents WHERE id = ?", (doc_id,)).fetchone() is None:
                raise _not_found("文档不存在")
            rows = conn.execute(
                """
                SELECT id, seq, heading, content, char_start, char_end
                FROM chunks WHERE doc_id = ? ORDER BY seq ASC, id ASC
                """,
                (doc_id,),
            ).fetchall()
            return {"items": [dict(row) for row in rows]}
        finally:
            conn.close()

    def delete_document(self, doc_id: str) -> dict[str, Any]:
        doc_id_to_remove = ""
        filename = ""
        kb_id = ""
        with self.db.lock:
            conn = self.db.connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute(
                    "SELECT id, kb_id, filename FROM documents WHERE id = ?", (doc_id,)
                ).fetchone()
                if row is None:
                    raise _not_found("文档不存在")
                doc_id_to_remove = row["id"]
                filename = row["filename"]
                kb_id = row["kb_id"]
                conn.execute(
                    "DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE doc_id = ?)",
                    (doc_id,),
                )
                conn.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
                conn.execute("DELETE FROM documents WHERE id = ?", (doc_id,))
                conn.execute(
                    "UPDATE kbs SET updated_at = ? WHERE id = ?",
                    (utc_now(), row["kb_id"]),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        self._remove_upload(doc_id_to_remove, filename)
        invalidate_kb_cache(kb_id, self.db.path)
        return {"ok": True}

    def reindex_kb(self, kb_id: str) -> dict[str, Any]:
        effective = self.config.effective()
        chunk_size = effective["retrieval"]["chunk_size"]
        chunk_overlap = effective["retrieval"]["chunk_overlap"]
        with self.db.lock:
            conn = self.db.connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                self._get_kb(conn, kb_id)
                docs = conn.execute(
                    "SELECT id, title, content FROM documents WHERE kb_id = ? ORDER BY created_at ASC, rowid ASC",
                    (kb_id,),
                ).fetchall()
                total_chunks = 0
                now = utc_now()
                for doc in docs:
                    try:
                        new_chunks = chunk_text(doc["content"], chunk_size, chunk_overlap)
                    except ValueError as exc:
                        raise ApiError(422, "unprocessable", f"文档《{doc['title']}》重建索引失败：{exc}") from exc
                    conn.execute(
                        "DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE doc_id = ?)",
                        (doc["id"],),
                    )
                    conn.execute("DELETE FROM chunks WHERE doc_id = ?", (doc["id"],))
                    for item in new_chunks:
                        tokens = index_tokens(item["content"], item["heading"], doc["title"])
                        cursor = conn.execute(
                            """
                            INSERT INTO chunks
                                (doc_id, kb_id, seq, heading, content, char_start, char_end, tokens)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                doc["id"],
                                kb_id,
                                item["seq"],
                                item["heading"],
                                item["content"],
                                item["char_start"],
                                item["char_end"],
                                tokens,
                            ),
                        )
                        conn.execute(
                            "INSERT INTO chunks_fts (rowid, tokens) VALUES (?, ?)",
                            (cursor.lastrowid, tokens),
                        )
                    total_chunks += len(new_chunks)
                    conn.execute(
                        "UPDATE documents SET chunk_count = ?, updated_at = ? WHERE id = ?",
                        (len(new_chunks), now, doc["id"]),
                    )
                conn.execute("UPDATE kbs SET updated_at = ? WHERE id = ?", (now, kb_id))
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        invalidate_kb_cache(kb_id, self.db.path)
        return {"ok": True, "documents": len(docs), "chunks": total_chunks}

    # ------------------------------------------------------------------
    # 检索
    # ------------------------------------------------------------------

    def search(self, kb_id: str, query: str, top_k: int | None = None) -> dict[str, Any]:
        started = time.perf_counter()
        effective = self.config.effective()
        limit = effective["retrieval"]["top_k"] if top_k is None else clamp_top_k(top_k)
        conn = self.db.connect()
        try:
            self._get_kb(conn, kb_id)
            results = search_chunks(
                conn,
                kb_id,
                query,
                top_k=limit,
                min_score=float(effective["retrieval"]["min_score"]),
            )
        finally:
            conn.close()
        took_ms = int(round((time.perf_counter() - started) * 1000))
        return {"query": query, "took_ms": took_ms, "results": results}

    def _search_for_chat(
        self, kb_id: str, question: str, top_k: int | None, effective: dict[str, Any]
    ) -> tuple[str, list[dict[str, Any]]]:
        limit = effective["retrieval"]["top_k"] if top_k is None else clamp_top_k(top_k)
        conn = self.db.connect()
        try:
            kb = self._get_kb(conn, kb_id)
            kb_name = kb["name"]
            results = search_chunks(
                conn,
                kb_id,
                question,
                top_k=limit,
                min_score=float(effective["retrieval"]["min_score"]),
            )
        finally:
            conn.close()
        return kb_name, results

    @staticmethod
    def _citations(results: list[dict[str, Any]]) -> list[dict[str, Any]]:
        citations: list[dict[str, Any]] = []
        for index, item in enumerate(results, start=1):
            citations.append(
                {
                    "index": index,
                    "chunk_id": item["chunk_id"],
                    "doc_id": item["doc_id"],
                    "doc_title": item["doc_title"],
                    "heading": item["heading"],
                    "seq": item["seq"],
                    "snippet": item["snippet"],
                    "content": item["content"],
                    "score": item["score"],
                }
            )
        return citations

    # ------------------------------------------------------------------
    # 问答
    # ------------------------------------------------------------------

    @staticmethod
    def _split_sentences(content: str) -> list[str]:
        pattern = re.compile(
            r"[^。！？!?；;\n]+(?:[。！？!?；;\n]+[”’」』）)》】]*)?|[。！？!?；;\n]+[”’」』）)》】]*"
        )
        pieces = pattern.findall(content or "")
        sentences: list[str] = []
        for piece in pieces:
            clean = re.sub(r"\s+", " ", piece).strip()
            if clean:
                sentences.append(clean)
        return sentences

    def _extractive_answer(self, question: str, results: list[dict[str, Any]]) -> str:
        q_tokens = tokenize_query(question)
        candidates: list[tuple[float, int, int, str]] = []
        for rank, result in enumerate(results):
            sentences = self._split_sentences(result["content"])
            # 排序靠前的片段整体更相关：给其中的句子一个随名次衰减的基础分，
            # 小节标题或文档标题命中查询词时再额外加分，避免低名次片段里
            # 仅仅碰巧包含同一缩写（例如 RAG_PORT）的句子挤进摘要。
            heading_tokens = set(tokenize(f"{result['heading']} {result['doc_title']}"))
            heading_hit = any(token in heading_tokens for token in q_tokens)
            rank_bonus = 0.16 / (1.0 + 0.75 * rank)
            heading_bonus = 0.08 if heading_hit else 0.0
            for pos, sentence in enumerate(sentences):
                token_set = set(tokenize(sentence))
                lowered = sentence.lower()
                # 英文/数字词项要求作为完整单词命中，避免把 RAG_PORT 里的 RAG
                # 当成命中了提问中的 RAG。
                whole_latin = set(
                    re.findall(r"[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*", sentence)
                )
                whole_latin = {word.lower() for word in whole_latin}
                hits = 0
                for token in q_tokens:
                    if token.isascii():
                        if token in whole_latin:
                            hits += 1
                    elif _term_in_tokens(token, token_set, lowered):
                        hits += 1
                coverage = hits / len(q_tokens) if q_tokens else 0.0
                position_bonus = 0.03 / (1.0 + 0.5 * pos)
                score = coverage + position_bonus + rank_bonus + heading_bonus
                if hits == 0 and q_tokens:
                    # 完全不含查询词项的句子不作为摘录候选，避免为了凑满
                    # 条数把无关内容（例如 RAG_PORT 那类误命中）混进摘要；
                    # 若所有句子都未命中，下方会退回显示首个片段开头。
                    continue
                candidates.append((score, rank, pos, sentence))
        candidates.sort(key=lambda item: (-item[0], item[1], item[2]))
        chosen: list[tuple[int, int, str]] = []
        seen: set[str] = set()
        total_chars = 0
        for _, rank, pos, sentence in candidates:
            if len(chosen) >= 6:
                break
            normalized = sentence.strip()
            if not normalized or normalized in seen:
                continue
            # 原文中可能本来就带有 [1] 之类的编号（示例文档就有），
            # 转成全角括号，避免被前端误认成我们追加的引用编号。
            normalized = re.sub(r"\[(\d+)\]", r"［\1］", normalized)
            remaining = 500 - total_chars
            if remaining < 20:
                break
            if len(normalized) > remaining:
                normalized = normalized[: max(1, remaining - 1)].rstrip() + "…"
            seen.add(sentence.strip())
            chosen.append((rank, pos, normalized))
            total_chars += len(normalized)
            if total_chars >= 500:
                break
        if not chosen:
            first = re.sub(r"\s+", " ", results[0]["content"]).strip()[:200]
            first = re.sub(r"\[(\d+)\]", r"［\1］", first)
            chosen = [(0, 0, first)]
        chosen.sort(key=lambda item: (item[0], item[1]))
        bullets = "\n".join(
            f"- {sentence} [{rank + 1}]" for rank, _, sentence in chosen
        )
        return "根据知识库中的相关内容，整理如下：\n\n" + bullets

    @staticmethod
    def _llm_client(llm_cfg: dict[str, Any]) -> LLMClient:
        return LLMClient(
            base_url=llm_cfg.get("base_url", ""),
            api_key=llm_cfg.get("api_key", ""),
            model=llm_cfg.get("model", ""),
            temperature=llm_cfg.get("temperature", 0.2),
            timeout_sec=llm_cfg.get("timeout_sec", 120),
        )

    @staticmethod
    def _llm_configured(llm_cfg: dict[str, Any]) -> bool:
        return bool(llm_cfg.get("base_url") and llm_cfg.get("api_key") and llm_cfg.get("model"))

    def _build_llm_messages(self, plan: dict[str, Any]) -> list[dict[str, str]]:
        messages: list[dict[str, str]] = [{"role": "system", "content": SYSTEM_PROMPT}]
        messages.extend(plan["history"])
        references: list[str] = []
        for citation in plan["citations"]:
            heading = citation["heading"] or "（无小节）"
            references.append(
                f"[{citation['index']}] 来源：《{citation['doc_title']}》· 小节：{heading}\n"
                f"{citation['content']}"
            )
        user_prompt = (
            "【参考资料】\n"
            + "\n\n".join(references)
            + "\n\n【问题】\n"
            + plan["question"]
        )
        messages.append({"role": "user", "content": user_prompt})
        return messages

    def prepare_chat(
        self,
        kb_id: Any,
        question: Any,
        top_k: Any = None,
        history: Any = None,
    ) -> dict[str, Any]:
        started = time.perf_counter()
        if not isinstance(kb_id, str) or not kb_id.strip():
            raise _bad("kb_id 不能为空")
        question_text = _validate_query_text(question, "question")
        limit = _validate_top_k(top_k)
        if history is not None and not isinstance(history, list):
            raise _bad("history 必须是数组")
        effective = self.config.effective()
        llm_cfg = effective["llm"]
        configured = self._llm_configured(llm_cfg)
        mode = "llm" if configured else "extractive"
        model = llm_cfg["model"] if configured else None
        kb_name, results = self._search_for_chat(kb_id, question_text, limit, effective)
        citations = self._citations(results)
        cleaned_history = _clean_history(history)
        no_result = not results
        answer: str | None
        if no_result:
            answer = NO_RESULT_TEMPLATE.format(kb_name=kb_name)
        elif mode == "extractive":
            answer = self._extractive_answer(question_text, results)
        else:
            answer = None
        return {
            "started": started,
            "question": question_text,
            "mode": mode,
            "model": model,
            "llm_cfg": copy.deepcopy(llm_cfg),
            "citations": citations,
            "no_result": no_result,
            "answer": answer,
            "history": cleaned_history,
        }

    @staticmethod
    def _meta_event(plan: dict[str, Any]) -> dict[str, Any]:
        return {
            "mode": plan["mode"],
            "model": plan["model"],
            "citations": plan["citations"],
            "no_result": plan["no_result"],
        }

    @staticmethod
    def _elapsed_ms(plan: dict[str, Any]) -> int:
        return int(round((time.perf_counter() - plan["started"]) * 1000))

    def chat_nonstream(self, plan: dict[str, Any]) -> dict[str, Any]:
        answer = plan["answer"]
        if answer is None:
            client = self._llm_client(plan["llm_cfg"])
            parts: list[str] = []
            try:
                for chunk in client.chat_stream(
                    self._build_llm_messages(plan),
                    temperature=plan["llm_cfg"].get("temperature", 0.2),
                    timeout=plan["llm_cfg"].get("timeout_sec", 120),
                ):
                    parts.append(chunk)
            except LLMError as exc:
                raise ApiError(502, "upstream_error", str(exc)) from exc
            answer = "".join(parts)
            if not answer:
                raise ApiError(502, "upstream_error", "模型服务未返回有效回答内容")
        return {
            "answer": answer,
            "mode": plan["mode"],
            "model": plan["model"],
            "citations": plan["citations"],
            "elapsed_ms": self._elapsed_ms(plan),
            "no_result": plan["no_result"],
        }

    def chat_events(self, plan: dict[str, Any]) -> Iterator[tuple[str, dict[str, Any]]]:
        yield "meta", self._meta_event(plan)
        answer = plan["answer"]
        if answer is not None:
            for piece in _slice_for_stream(answer):
                yield "delta", {"text": piece}
            yield "done", {"elapsed_ms": self._elapsed_ms(plan)}
            return
        produced = False
        try:
            client = self._llm_client(plan["llm_cfg"])
            for chunk in client.chat_stream(
                self._build_llm_messages(plan),
                temperature=plan["llm_cfg"].get("temperature", 0.2),
                timeout=plan["llm_cfg"].get("timeout_sec", 120),
            ):
                if chunk:
                    produced = True
                    yield "delta", {"text": chunk}
            if not produced:
                raise LLMError("模型服务未返回有效回答内容")
        except LLMError as exc:
            yield "error", {"message": str(exc)}
            return
        except GeneratorExit:
            raise
        except Exception:
            logger.exception("流式回答发生未预期异常")
            yield "error", {"message": "模型服务调用失败，请稍后重试"}
            return
        yield "done", {"elapsed_ms": self._elapsed_ms(plan)}

    # ------------------------------------------------------------------
    # 设置与健康检查
    # ------------------------------------------------------------------

    def health(self) -> dict[str, Any]:
        effective = self.config.effective()
        configured = self._llm_configured(effective["llm"])
        return {
            "status": "ok",
            "version": VERSION,
            "mode": "llm" if configured else "extractive",
            "model": effective["llm"]["model"] if configured else None,
            "llm_configured": configured,
        }

    def get_settings(self) -> dict[str, Any]:
        return self.config.public()

    def update_settings(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise _bad("请求体必须是 JSON 对象")
        persisted = self.config.persisted()
        raw_patch: dict[str, dict[str, Any]] = {}

        if "llm" in payload:
            llm_patch = payload["llm"]
            if not isinstance(llm_patch, dict):
                raise _bad("llm 必须是对象")
            clean: dict[str, Any] = {}
            if "base_url" in llm_patch:
                value = llm_patch["base_url"]
                if not isinstance(value, str):
                    raise _bad("llm.base_url 必须是字符串")
                value = value.strip()
                if value:
                    if any(ch.isspace() for ch in value):
                        raise _bad("llm.base_url 不能包含空白字符")
                    parts = urllib.parse.urlsplit(value)
                    if parts.scheme not in ("http", "https") or not parts.netloc:
                        raise _bad("llm.base_url 必须为空或有效的 http(s) URL")
                    if parts.query or parts.fragment:
                        raise _bad("llm.base_url 不应包含查询参数或片段")
                clean["base_url"] = value
            if "api_key" in llm_patch and llm_patch["api_key"] is not None:
                value = llm_patch["api_key"]
                if not isinstance(value, str):
                    raise _bad("llm.api_key 必须是字符串")
                clean["api_key"] = value.strip()
            if "model" in llm_patch:
                value = llm_patch["model"]
                if not isinstance(value, str):
                    raise _bad("llm.model 必须是字符串")
                clean["model"] = value.strip()
            if "temperature" in llm_patch:
                value = llm_patch["temperature"]
                if isinstance(value, bool) or not isinstance(value, (int, float)):
                    raise _bad("llm.temperature 必须是数字")
                if not 0 <= value <= 2:
                    raise _bad("llm.temperature 必须在 0 到 2 之间")
                clean["temperature"] = float(value)
            if clean:
                raw_patch["llm"] = clean

        if "retrieval" in payload:
            retrieval_patch = payload["retrieval"]
            if not isinstance(retrieval_patch, dict):
                raise _bad("retrieval 必须是对象")
            clean = {}
            int_ranges = {
                "top_k": (1, 10, "retrieval.top_k 必须是 1 到 10 之间的整数"),
                "chunk_size": (200, 2000, "retrieval.chunk_size 必须是 200 到 2000 之间的整数"),
                "chunk_overlap": (0, 500, "retrieval.chunk_overlap 必须是 0 到 500 之间的整数"),
            }
            for key, (low, high, message) in int_ranges.items():
                if key in retrieval_patch:
                    value = retrieval_patch[key]
                    if isinstance(value, bool) or not isinstance(value, int):
                        raise _bad(message)
                    if not low <= value <= high:
                        raise _bad(message)
                    clean[key] = value
            if "min_score" in retrieval_patch:
                value = retrieval_patch["min_score"]
                if isinstance(value, bool) or not isinstance(value, (int, float)):
                    raise _bad("retrieval.min_score 必须是 0 到 1 之间的数字")
                if not 0 <= value <= 1:
                    raise _bad("retrieval.min_score 必须在 0 到 1 之间")
                clean["min_score"] = float(value)
            if "chunk_size" in clean or "chunk_overlap" in clean:
                new_size = clean.get("chunk_size", persisted["retrieval"]["chunk_size"])
                new_overlap = clean.get("chunk_overlap", persisted["retrieval"]["chunk_overlap"])
                if new_overlap >= new_size:
                    raise _bad("chunk_overlap 必须小于 chunk_size")
            if clean:
                raw_patch["retrieval"] = clean

        if raw_patch:
            self.config.apply_raw_patch(raw_patch)
        return self.config.public()

    def test_llm_connection(self, payload: Any) -> dict[str, Any]:
        effective = self.config.effective()["llm"]
        override = payload.get("llm") if isinstance(payload, dict) else None
        if override is not None and not isinstance(override, dict):
            return {"ok": False, "message": "llm 必须是对象", "latency_ms": 0}
        base_url = effective.get("base_url", "")
        api_key = effective.get("api_key", "")
        model = effective.get("model", "")
        if isinstance(override, dict):
            if "base_url" in override:
                if not isinstance(override["base_url"], str):
                    return {"ok": False, "message": "base_url 必须是字符串", "latency_ms": 0}
                base_url = override["base_url"].strip()
            if "model" in override:
                if not isinstance(override["model"], str):
                    return {"ok": False, "message": "model 必须是字符串", "latency_ms": 0}
                model = override["model"].strip()
            if "api_key" in override:
                value = override["api_key"]
                if value is not None and not isinstance(value, str):
                    return {"ok": False, "message": "api_key 必须是字符串", "latency_ms": 0}
                # 测试接口里 "" 与 null 都表示沿用已保存密钥。
                if isinstance(value, str) and value.strip():
                    api_key = value.strip()
        client = LLMClient(
            base_url=base_url,
            api_key=api_key,
            model=model,
            temperature=effective.get("temperature", 0.2),
            timeout_sec=effective.get("timeout_sec", 120),
        )
        try:
            return client.test_connection()
        except Exception as exc:  # 测试接口始终返回 200 + ok:false
            logger.exception("连接测试异常")
            message = str(exc)
            if client.api_key:
                message = message.replace(client.api_key, "***")
            return {
                "ok": False,
                "message": f"连接测试失败：{message}"[:500],
                "latency_ms": 0,
            }


# ---------------------------------------------------------------------------
# multipart/form-data 解析（Python 3.15 已移除 cgi，这里手写）
# ---------------------------------------------------------------------------

_DISPOSITION_NAME_RE = re.compile(r'(?:^|;)\s*name\s*=\s*(?:"([^"]*)"|([^;\s]+))', re.I)
_DISPOSITION_FILENAME_RE = re.compile(r'(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;\s]+))', re.I)
_DISPOSITION_FILENAME_STAR_RE = re.compile(r"(?:^|;)\s*filename\*\s*=\s*([^;\s]+)", re.I)


def _decode_header_text(blob: bytes) -> str:
    try:
        return blob.decode("utf-8")
    except UnicodeDecodeError:
        return blob.decode("latin-1", errors="replace")


def _parse_content_disposition(value: str) -> tuple[str | None, str | None, bool]:
    name_match = _DISPOSITION_NAME_RE.search(value)
    name = None
    if name_match:
        name = name_match.group(1) if name_match.group(1) is not None else name_match.group(2)
    star_match = _DISPOSITION_FILENAME_STAR_RE.search(value)
    filename_match = _DISPOSITION_FILENAME_RE.search(value)
    has_filename = bool(star_match or filename_match)
    filename: str | None = None
    if star_match:
        raw_value = star_match.group(1).strip().strip('"')
        try:
            # 形如 UTF-8''%E4%B8%AD%E6%96%87.md
            if "''" in raw_value:
                charset, encoded = raw_value.split("''", 1)
                charset = charset or "utf-8"
            else:
                charset, encoded = "utf-8", raw_value
            filename = urllib.parse.unquote(encoded, encoding=charset, errors="replace")
        except (LookupError, ValueError):
            filename = urllib.parse.unquote(raw_value, encoding="utf-8", errors="replace")
    elif filename_match:
        filename = (
            filename_match.group(1)
            if filename_match.group(1) is not None
            else filename_match.group(2)
        )
    return name, filename, has_filename


def parse_multipart_files(content_type: str | None, body: bytes) -> list[tuple[str, bytes]]:
    """解析 multipart/form-data，返回名为 file 的文件部件 [(原始 filename, data)]。"""
    if not content_type:
        raise _bad("上传请求必须使用 multipart/form-data")
    media_type, _, params = content_type.partition(";")
    if media_type.strip().lower() != "multipart/form-data":
        raise _bad("上传请求必须使用 multipart/form-data")
    boundary_match = re.search(r'boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))', params, re.I)
    if not boundary_match:
        raise _bad("multipart/form-data 请求缺少 boundary")
    boundary = boundary_match.group(1) if boundary_match.group(1) is not None else boundary_match.group(2)
    if not boundary:
        raise _bad("multipart/form-data 的 boundary 不能为空")
    delimiter = b"--" + boundary.encode("latin-1", errors="ignore")
    segments = body.split(delimiter)
    if len(segments) <= 1:
        raise _bad("multipart 请求格式无效")
    files: list[tuple[str, bytes]] = []
    for segment in segments[1:]:
        if segment.startswith(b"--"):
            break
        if segment.startswith(b"\r\n"):
            segment = segment[2:]
        elif segment.startswith(b"\n"):
            segment = segment[1:]
        if b"\r\n\r\n" in segment:
            header_blob, data = segment.split(b"\r\n\r\n", 1)
        elif b"\n\n" in segment:
            header_blob, data = segment.split(b"\n\n", 1)
        else:
            continue
        # 分隔符前的最后一个 CRLF 属于 multipart 结构，不属于文件内容。
        if data.endswith(b"\r\n"):
            data = data[:-2]
        elif data.endswith(b"\n"):
            data = data[:-1]
        headers_text = _decode_header_text(header_blob)
        disposition: str | None = None
        for line in headers_text.replace("\r\n", "\n").split("\n"):
            if ":" not in line:
                continue
            header_name, header_value = line.split(":", 1)
            if header_name.strip().lower() == "content-disposition":
                disposition = header_value.strip()
                break
        if not disposition:
            continue
        name, filename, has_filename = _parse_content_disposition(disposition)
        if name != "file" or not has_filename or filename is None:
            continue
        files.append((filename, data))
    if not files:
        raise _bad("未找到名为 file 的文件部件")
    return files
