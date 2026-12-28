"""中英文混合分词、FTS5 索引与 BM25 + 词项覆盖度混合检索。"""

from __future__ import annotations

import math
import os
import re
import sqlite3
import threading

_CJK_CLASS = "\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002fa1f"
_TOKEN_RE = re.compile(f"([{_CJK_CLASS}]+)|([A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*)")

_STOP_CHARS = set(
    "的了呢吗吧啊呀嘛哦哈是在和与及或也都就还而但很更最这那哪什么怎如何请问可以能否是否"
    "我你他她它们个些有为对把被让给从到之其且并"
)
_EXTRA_STOP_BIGRAMS = {
    "介绍",
    "说明",
    "告诉",
    "知道",
    "解释",
    "一下",
    "怎样",
    "怎么样",
    "请问",
    "什么",
    "怎么",
    "如何",
    "是否",
    "可以",
    "能否",
    "哪些",
    "哪个",
    "哪里",
    "多少",
    "几个",
    "为何",
    "为什么",
}
_ENGLISH_STOPWORDS = {
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "by",
    "can",
    "could",
    "did",
    "do",
    "does",
    "explain",
    "for",
    "from",
    "had",
    "has",
    "have",
    "how",
    "i",
    "in",
    "is",
    "it",
    "may",
    "me",
    "might",
    "must",
    "my",
    "no",
    "not",
    "of",
    "on",
    "or",
    "please",
    "shall",
    "should",
    "tell",
    "that",
    "the",
    "this",
    "to",
    "was",
    "we",
    "were",
    "what",
    "when",
    "where",
    "which",
    "who",
    "whom",
    "whose",
    "why",
    "will",
    "with",
    "would",
    "you",
    "about",
}

# 多知识库并存时，按 (数据库路径, kb_id) 缓存“块级文档频率”。
# 单知识库（或所有块都属于当前库）时直接用 FTS5 词表，无需缓存。
_DF_CACHE: dict[tuple[str, str], dict[str, int]] = {}
_DF_CACHE_LOCK = threading.Lock()


def clear_search_cache() -> None:
    with _DF_CACHE_LOCK:
        _DF_CACHE.clear()


def invalidate_kb_cache(kb_id: str, db_path: str | os.PathLike[str] | None = None) -> None:
    if db_path is None:
        with _DF_CACHE_LOCK:
            for key in [key for key in _DF_CACHE if key[1] == kb_id]:
                _DF_CACHE.pop(key, None)
        return
    normalized = os.path.normcase(os.path.abspath(os.fspath(db_path)))
    with _DF_CACHE_LOCK:
        _DF_CACHE.pop((normalized, kb_id), None)


def _is_cjk(char: str) -> bool:
    code = ord(char)
    return (
        0x3400 <= code <= 0x4DBF
        or 0x4E00 <= code <= 0x9FFF
        or 0xF900 <= code <= 0xFAFF
        or 0x20000 <= code <= 0x2FA1F
    )


def tokenize(text: str) -> list[str]:
    """中文连续字符切二元组，英文/数字按小写词（带分隔符时同时保留子词）。"""
    if not text:
        return []
    result: list[str] = []
    seen: set[str] = set()

    def add(token: str) -> None:
        if token and token not in seen:
            seen.add(token)
            result.append(token)

    for match in _TOKEN_RE.finditer(text):
        cjk, latin = match.group(1), match.group(2)
        if cjk:
            if len(cjk) == 1:
                add(cjk)
            else:
                for index in range(len(cjk) - 1):
                    add(cjk[index : index + 2])
        elif latin:
            lowered = latin.lower()
            add(lowered)
            parts = [part for part in re.split(r"[._-]+", lowered) if part]
            if len(parts) > 1:
                for part in parts:
                    add(part)
    return result


def tokenize_query(query: str) -> list[str]:
    raw = tokenize(query)
    kept: list[str] = []
    for token in raw:
        if len(token) == 1 and _is_cjk(token):
            if token in _STOP_CHARS:
                continue
        elif len(token) == 2 and all(_is_cjk(ch) for ch in token):
            if token[0] in _STOP_CHARS and token[1] in _STOP_CHARS:
                continue
            if token in _EXTRA_STOP_BIGRAMS:
                continue
        elif token in _ENGLISH_STOPWORDS:
            continue
        kept.append(token)
    return kept or raw


def index_tokens(content: str, heading: str, doc_title: str) -> str:
    return " ".join(tokenize(f"{content} {heading} {doc_title}"))


def make_snippet(content: str, limit: int = 180) -> str:
    text = re.sub(r"\s+", " ", content or "").strip()
    if len(text) > limit:
        return text[:limit].rstrip() + "…"
    return text


def _fts_phrase(token: str) -> str:
    return '"' + token.replace('"', '""') + '"'


def _clean_phrase(text: str) -> str:
    return re.sub(r"[\W_]+", "", (text or "").lower())


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _term_in_tokens(token: str, token_set: set[str], text_lower: str) -> bool:
    if token in token_set:
        return True
    parts = [part for part in re.split(r"[._-]+", token) if part]
    if len(parts) > 1 and all(part in token_set for part in parts):
        return True
    if len(token) == 1 and _is_cjk(token) and token in text_lower:
        return True
    return False


def _candidate_rows_fts(
    conn: sqlite3.Connection, kb_id: str, tokens: list[str]
) -> list[dict]:
    if not tokens:
        return []
    match_query = " OR ".join(_fts_phrase(token) for token in tokens)
    rows = conn.execute(
        """
        SELECT c.id AS chunk_id, c.doc_id AS doc_id, c.heading, c.seq, c.content,
               c.tokens, d.title AS doc_title, bm25(chunks_fts) AS rank
        FROM chunks_fts
        JOIN chunks c ON c.id = chunks_fts.rowid
        JOIN documents d ON d.id = c.doc_id
        WHERE c.kb_id = ? AND chunks_fts MATCH ?
        ORDER BY bm25(chunks_fts) ASC
        LIMIT 80
        """,
        (kb_id, match_query),
    ).fetchall()
    return [dict(row) for row in rows]


def _candidate_rows_like(
    conn: sqlite3.Connection, kb_id: str, raw_query: str
) -> list[dict]:
    raw = raw_query.strip()
    if not raw:
        return []
    pattern = f"%{_escape_like(raw)}%"
    rows = conn.execute(
        """
        SELECT c.id AS chunk_id, c.doc_id AS doc_id, c.heading, c.seq, c.content,
               c.tokens, d.title AS doc_title, NULL AS rank
        FROM chunks c
        JOIN documents d ON d.id = c.doc_id
        WHERE c.kb_id = ?
          AND (c.content LIKE ? ESCAPE '\\' OR c.heading LIKE ? ESCAPE '\\')
        ORDER BY c.id ASC
        LIMIT 20
        """,
        (kb_id, pattern, pattern),
    ).fetchall()
    return [dict(row) for row in rows]


def _document_frequency(conn: sqlite3.Connection, kb_id: str, token: str) -> int:
    try:
        row = conn.execute(
            """
            SELECT COUNT(*)
            FROM chunks_fts
            JOIN chunks c ON c.id = chunks_fts.rowid
            WHERE c.kb_id = ? AND chunks_fts MATCH ?
            """,
            (kb_id, _fts_phrase(token)),
        ).fetchone()
        return int(row[0]) if row else 0
    except sqlite3.Error:
        return 0


def _token_parts(token: str) -> list[str]:
    return [part for part in re.split(r"[._-]+", token) if part]


def _vocab_counts(conn: sqlite3.Connection, tokens: list[str]) -> dict[str, int]:
    """用全局 FTS5 词表一次取回所有词的块频（很快，不随命中数增长）。"""
    wanted_terms: set[str] = set()
    for token in tokens:
        wanted_terms.add(token)
        parts = _token_parts(token)
        if len(parts) > 1:
            wanted_terms.update(parts)
    if not wanted_terms:
        return {}
    try:
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS temp.chunks_vocab "
            "USING fts5vocab('main', 'chunks_fts', 'row')"
        )
        placeholders = ",".join("?" for _ in wanted_terms)
        rows = conn.execute(
            f"SELECT term, doc FROM temp.chunks_vocab WHERE term IN ({placeholders})",
            tuple(wanted_terms),
        ).fetchall()
    except sqlite3.Error:
        return {token: 0 for token in tokens}
    vocab = {row["term"]: int(row["doc"]) for row in rows}
    result: dict[str, int] = {}
    for token in tokens:
        if token in vocab:
            result[token] = vocab[token]
            continue
        parts = _token_parts(token)
        if len(parts) > 1 and all(part in vocab for part in parts):
            # 带 -_. 的词在 FTS 词表里被拆成多个子词，取其子词 df 的最小值作为近似。
            result[token] = min(vocab[part] for part in parts)
        else:
            result[token] = 0
    return result


def _query_document_frequencies(
    conn: sqlite3.Connection,
    kb_id: str,
    tokens: list[str],
    kb_chunk_count: int,
) -> dict[str, int]:
    global_chunk_count = int(conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0])
    global_vocab = _vocab_counts(conn, tokens)
    if kb_chunk_count >= global_chunk_count:
        # 索引里所有块都属于当前库时，全局 df 即当前库 df，且耗时在 1ms 量级。
        return {token: global_vocab.get(token, 0) for token in tokens}

    # 多库并存：首次查询某 token 时用带 kb 过滤的 FTS COUNT 求精确 df，随后进入缓存。
    database_row = conn.execute("PRAGMA database_list").fetchone()
    db_file = database_row["file"] if database_row is not None else ""
    cache_key = (os.path.normcase(os.path.abspath(db_file or ".")), kb_id)
    with _DF_CACHE_LOCK:
        cache = _DF_CACHE.setdefault(cache_key, {})
        cached = {token: cache[token] for token in tokens if token in cache}
    missing = [token for token in tokens if token not in cached]
    if missing:
        fresh: dict[str, int] = {}
        for token in missing:
            if global_vocab.get(token, 0) == 0:
                fresh[token] = 0
            else:
                fresh[token] = _document_frequency(conn, kb_id, token)
        cached.update(fresh)
        with _DF_CACHE_LOCK:
            # 计算期间可能已被写操作失效；只有缓存仍存在时才写回，避免竞态下拉回旧值。
            current = _DF_CACHE.get(cache_key)
            if current is not None:
                current.update(fresh)
    return cached


def search_chunks(
    conn: sqlite3.Connection,
    kb_id: str,
    query: str,
    top_k: int = 5,
    min_score: float = 0.12,
) -> list[dict]:
    """在当前知识库内召回并重排，返回 API 所需的检索结果列表。"""
    top_k = max(1, min(10, int(top_k)))
    total_row = conn.execute(
        "SELECT COUNT(*) FROM chunks WHERE kb_id = ?", (kb_id,)
    ).fetchone()
    total_chunks = int(total_row[0]) if total_row else 0
    if total_chunks <= 0:
        return []

    q_tokens = tokenize_query(query)
    candidates = _candidate_rows_fts(conn, kb_id, q_tokens)
    used_like = False
    if not candidates:
        used_like = True
        candidates = _candidate_rows_like(conn, kb_id, query)
    if not candidates:
        return []

    ranks = [row["rank"] for row in candidates if row["rank"] is not None]
    if ranks:
        best_rank = min(ranks)
        worst_rank = max(ranks)
        rank_span = worst_rank - best_rank
    else:
        best_rank = worst_rank = 0.0
        rank_span = 0.0

    df_by_token = _query_document_frequencies(conn, kb_id, q_tokens, total_chunks)
    idf_by_token: dict[str, float] = {
        token: math.log(1.0 + (total_chunks - df + 0.5) / (df + 0.5))
        for token, df in df_by_token.items()
    }
    total_idf = sum(idf_by_token.values())
    query_clean = _clean_phrase(query)

    title_cache: dict[str, set[str]] = {}
    heading_cache: dict[str, set[str]] = {}
    scored: list[dict] = []
    for row in candidates:
        content = row["content"] or ""
        heading = row["heading"] or ""
        doc_title = row["doc_title"] or ""
        token_set = set((row["tokens"] or "").split())
        content_lower = content.lower()

        rank = row["rank"]
        if used_like or rank is None:
            bm25_norm = 0.5
        elif rank_span > 1e-9:
            bm25_norm = (worst_rank - rank) / rank_span
        else:
            bm25_norm = 1.0
        bm25_norm = max(0.0, min(1.0, bm25_norm))

        if total_idf > 0:
            coverage = (
                sum(
                    idf
                    for token, idf in idf_by_token.items()
                    if _term_in_tokens(token, token_set, content_lower)
                )
                / total_idf
            )
        else:
            coverage = 0.0

        if doc_title not in title_cache:
            title_cache[doc_title] = set(tokenize(doc_title))
        if heading not in heading_cache:
            heading_cache[heading] = set(tokenize(heading))
        heading_title_set = title_cache[doc_title] | heading_cache[heading]
        heading_title_lower = f"{doc_title} {heading}".lower()
        if total_idf > 0:
            title_bonus = (
                sum(
                    idf
                    for token, idf in idf_by_token.items()
                    if _term_in_tokens(token, heading_title_set, heading_title_lower)
                )
                / total_idf
            )
        else:
            title_bonus = 0.0

        phrase_bonus = 0.0
        heading_phrase_bonus = 0.0
        if query_clean:
            heading_clean = _clean_phrase(heading)
            title_clean = _clean_phrase(doc_title)
            if query_clean in _clean_phrase(content) or query_clean in heading_clean:
                phrase_bonus = 1.0
            # 当用户的完整问题正好是一个小节标题（如「什么是 RAG」）时，
            # 这是比 BM25 词频更强的相关性信号，单独强化。
            if query_clean in heading_clean or query_clean in title_clean:
                heading_phrase_bonus = 1.0

        score = (
            0.45 * bm25_norm
            + 0.35 * coverage
            + 0.12 * title_bonus
            + 0.08 * phrase_bonus
            + 0.32 * heading_phrase_bonus
        )
        score = round(max(0.0, min(1.0, score)), 4)
        if score < min_score:
            continue
        scored.append(
            {
                "chunk_id": int(row["chunk_id"]),
                "doc_id": row["doc_id"],
                "doc_title": doc_title,
                "heading": heading,
                "seq": int(row["seq"]),
                "content": content,
                "snippet": make_snippet(content),
                "score": score,
                "_rank": rank if rank is not None else 0.0,
            }
        )

    scored.sort(key=lambda item: (-item["score"], item["_rank"], item["chunk_id"]))
    results: list[dict] = []
    for item in scored[:top_k]:
        item.pop("_rank", None)
        results.append(item)
    return results
