"""结构感知的文本切块（按字符数，而不是 token 数）。"""

from __future__ import annotations

import re
from dataclasses import dataclass

_HEADING_RE = re.compile(r"^(#{1,6})[ \t]+(.+)$")
_SENTENCE_END_RE = re.compile(r"[。！？!?；;\n]+[”’」』）)》】]*|[.](?=\s)")
_OVERLAP_BOUNDARY_RE = re.compile(r"[。！？!?；;\n]")


@dataclass
class _Block:
    kind: str
    text: str
    start: int
    end: int


@dataclass
class _Unit:
    text: str
    start: int
    end: int


def validate_chunk_params(chunk_size: int, chunk_overlap: int) -> None:
    if isinstance(chunk_size, bool) or not isinstance(chunk_size, int):
        raise ValueError("chunk_size 必须是整数")
    if not 200 <= chunk_size <= 2000:
        raise ValueError("chunk_size 必须在 200 到 2000 之间")
    if isinstance(chunk_overlap, bool) or not isinstance(chunk_overlap, int):
        raise ValueError("chunk_overlap 必须是整数")
    if not 0 <= chunk_overlap <= 500:
        raise ValueError("chunk_overlap 必须在 0 到 500 之间")
    if chunk_overlap >= chunk_size:
        raise ValueError("chunk_overlap 必须小于 chunk_size")


def _trim_span(text: str, start: int, end: int) -> tuple[str, int, int]:
    raw = text[start:end]
    left = len(raw) - len(raw.lstrip())
    right = len(raw.rstrip())
    return raw[left:right], start + left, start + right


def _hard_split(text: str, start: int, target: int) -> list[_Unit]:
    units: list[_Unit] = []
    offset = 0
    while offset < len(text):
        piece = text[offset : offset + target]
        clean, s, e = _trim_span(piece, 0, len(piece))
        if clean:
            units.append(_Unit(clean, start + offset + s, start + offset + e))
        offset += target
    return units


def _split_sections(text: str) -> list[tuple[str, int, int]]:
    """按 Markdown 标题分节，返回 (标题路径, 正文起点, 正文终点)。"""
    sections: list[tuple[str, int, int]] = []
    stack: list[str | None] = [None] * 6
    current_heading = ""
    body_start = 0
    in_fence = False
    pos = 0
    for raw_line in text.splitlines(keepends=True):
        line = raw_line.rstrip("\r\n")
        stripped = line.lstrip()
        if in_fence:
            if stripped.startswith("```"):
                in_fence = False
            pos += len(raw_line)
            continue
        if stripped.startswith("```"):
            in_fence = True
            pos += len(raw_line)
            continue
        match = _HEADING_RE.match(line)
        if match:
            heading = re.sub(r"[ \t]+#+$", "", match.group(2)).strip()
            if heading:
                if pos > body_start:
                    sections.append((current_heading, body_start, pos))
                level = len(match.group(1))
                stack[level - 1] = heading
                for idx in range(level, 6):
                    stack[idx] = None
                current_heading = " > ".join(item for item in stack if item)
                body_start = pos + len(raw_line)
        pos += len(raw_line)
    if len(text) > body_start:
        sections.append((current_heading, body_start, len(text)))
    elif current_heading and len(text) == body_start:
        # 文末只有标题、没有正文：也记录这个空小节，供上层生成标题占位块。
        sections.append((current_heading, body_start, len(text)))
    return sections


def _extract_blocks(text: str, start: int, end: int) -> list[_Block]:
    lines: list[tuple[int, int, str]] = []
    pos = start
    for raw_line in text[start:end].splitlines(keepends=True):
        lines.append((pos, pos + len(raw_line), raw_line.rstrip("\r\n")))
        pos += len(raw_line)
    blocks: list[_Block] = []
    n = len(lines)
    i = 0

    def is_fence(line: str) -> bool:
        return line.lstrip().startswith("```")

    def is_table(line: str) -> bool:
        return line.lstrip().startswith("|")

    while i < n:
        line_start, _, line = lines[i]
        if not line.strip():
            i += 1
            continue
        if is_fence(line):
            j = i + 1
            while j < n:
                if is_fence(lines[j][2]):
                    j += 1
                    break
                j += 1
            block_end = lines[j - 1][1]
            clean, s, e = _trim_span(text, line_start, block_end)
            if clean:
                blocks.append(_Block("code", clean, s, e))
            i = j
        elif is_table(line):
            j = i + 1
            while j < n and lines[j][2].strip() and is_table(lines[j][2]):
                j += 1
            block_end = lines[j - 1][1]
            clean, s, e = _trim_span(text, line_start, block_end)
            if clean:
                blocks.append(_Block("table", clean, s, e))
            i = j
        else:
            j = i + 1
            while (
                j < n
                and lines[j][2].strip()
                and not is_fence(lines[j][2])
                and not is_table(lines[j][2])
            ):
                j += 1
            block_end = lines[j - 1][1]
            clean, s, e = _trim_span(text, line_start, block_end)
            if clean:
                blocks.append(_Block("paragraph", clean, s, e))
            i = j
    return blocks


def _line_or_table_units(block: _Block, target: int, max_len: int) -> list[_Unit]:
    if len(block.text) <= max_len:
        return [_Unit(block.text, block.start, block.end)]
    items: list[tuple[str, int, int, str]] = []
    pos = 0
    first_line = True
    for raw_line in block.text.splitlines(keepends=True):
        line = raw_line.rstrip("\r\n")
        line_start = block.start + pos
        clean, s, e = _trim_span(line, 0, len(line))
        if clean:
            sep = "" if first_line else "\n"
            first_line = False
            if len(clean) <= target:
                items.append((clean, line_start + s, line_start + e, sep))
            else:
                pieces = _hard_split(clean, line_start + s, target)
                for index, piece in enumerate(pieces):
                    items.append((piece.text, piece.start, piece.end, sep if index == 0 else ""))
        pos += len(raw_line)
    if not items:
        return []
    units: list[_Unit] = []
    cur = ""
    cur_start = 0
    cur_end = 0
    for item_text, item_start, item_end, sep in items:
        candidate = cur + (sep if cur else "") + item_text
        if cur and len(candidate) > target:
            units.append(_Unit(cur, cur_start, cur_end))
            cur = item_text
            cur_start = item_start
            cur_end = item_end
        else:
            if not cur:
                cur_start = item_start
            cur = candidate
            cur_end = item_end
    if cur:
        units.append(_Unit(cur, cur_start, cur_end))
    return units


def _paragraph_units(block: _Block, target: int, max_len: int) -> list[_Unit]:
    if len(block.text) <= max_len:
        return [_Unit(block.text, block.start, block.end)]
    text = block.text
    spans: list[tuple[int, int]] = []
    pos = 0
    for match in _SENTENCE_END_RE.finditer(text):
        if match.end() > pos:
            spans.append((pos, match.end()))
            pos = match.end()
    if pos < len(text):
        spans.append((pos, len(text)))

    items: list[tuple[str, int, int, str]] = []
    prev_end: int | None = None
    for span_start, span_end in spans:
        clean, s, e = _trim_span(text, span_start, span_end)
        if not clean:
            continue
        if prev_end is None:
            sep = ""
        else:
            gap = text[prev_end:s]
            sep = "\n" if "\n" in gap else (" " if gap else "")
        if len(clean) <= max_len:
            items.append((clean, block.start + s, block.start + e, sep))
        else:
            pieces = _hard_split(clean, block.start + s, target)
            for index, piece in enumerate(pieces):
                items.append((piece.text, piece.start, piece.end, sep if index == 0 else ""))
        prev_end = e
    if not items:
        return [_Unit(block.text, block.start, block.end)]

    units: list[_Unit] = []
    cur = ""
    cur_start = 0
    cur_end = 0
    for item_text, item_start, item_end, sep in items:
        candidate = cur + (sep if cur else "") + item_text
        if cur and len(candidate) > max_len:
            units.append(_Unit(cur, cur_start, cur_end))
            cur = item_text
            cur_start = item_start
            cur_end = item_end
        else:
            if not cur:
                cur_start = item_start
            cur = candidate
            cur_end = item_end
    if cur:
        units.append(_Unit(cur, cur_start, cur_end))
    return units


def _semantic_suffix(previous: str, overlap: int) -> str:
    if overlap <= 0 or not previous:
        return ""
    raw = previous[-overlap:]
    match = _OVERLAP_BOUNDARY_RE.search(raw)
    if match and match.end() <= max(1, int(overlap * 0.35)):
        candidate = raw[match.end() :].strip()
        if len(candidate) >= int(overlap * 0.35):
            return candidate
    return raw.strip()


def _pack_units(units: list[_Unit], target: int, overlap: int, max_len: int) -> list[dict]:
    packed: list[dict] = []
    current = ""
    current_start = 0
    current_end = 0

    def flush() -> None:
        nonlocal current, current_start, current_end
        clean = current.strip()
        if clean:
            packed.append(
                {"content": clean, "char_start": current_start, "char_end": current_end}
            )
        current = ""
        current_start = 0
        current_end = 0

    for unit in units:
        if not current:
            current = unit.text
            current_start = unit.start
            current_end = unit.end
            continue
        candidate = current + "\n\n" + unit.text
        if len(candidate) <= max_len:
            current = candidate
            current_end = unit.end
            continue
        previous = current
        previous_start = current_start
        flush()
        overlap_text = _semantic_suffix(previous, overlap) if overlap > 0 else ""
        if overlap_text:
            room = max_len - len(unit.text) - 2
            if room <= 0:
                overlap_text = ""
            elif len(overlap_text) > room:
                overlap_text = overlap_text[-room:].lstrip()
        if overlap_text:
            current = overlap_text + "\n\n" + unit.text
            current_start = max(previous_start + 1, unit.start - len(overlap_text) - 2)
            current_start = min(current_start, unit.start)
        else:
            current = unit.text
            current_start = unit.start
        current_end = unit.end
    flush()
    return packed


def chunk_text(text: str, chunk_size: int = 600, chunk_overlap: int = 80) -> list[dict]:
    """把解析后的文本切成带小节路径与近似字符偏移的片段。

    返回：[{seq, heading, content, char_start, char_end}, ...]
    """
    if not isinstance(text, str):
        raise ValueError("待切块文本必须是字符串")
    validate_chunk_params(chunk_size, chunk_overlap)
    if not text.strip():
        raise ValueError("文本内容为空，无法切块")
    target = chunk_size
    max_len = int(chunk_size * 1.2)
    chunks: list[dict] = []
    last_heading = ""
    for heading, section_start, section_end in _split_sections(text):
        if heading:
            last_heading = heading
        units: list[_Unit] = []
        for block in _extract_blocks(text, section_start, section_end):
            if block.kind == "paragraph":
                units.extend(_paragraph_units(block, target, max_len))
            else:
                units.extend(_line_or_table_units(block, target, max_len))
        if not units:
            if (
                heading
                and section_end == len(text)
                and not text[section_start:section_end].strip()
            ):
                # 文档以孤立标题结尾（或整篇只有标题）时，保留标题为可检索占位块。
                leaf = heading.split(" > ")[-1]
                end = max(1, section_start)
                start = max(0, end - len(leaf) - 1)
                units = [_Unit(leaf, start, end)]
            else:
                continue
        for item in _pack_units(units, target, chunk_overlap, max_len):
            chunks.append(
                {
                    "heading": heading,
                    "content": item["content"],
                    "char_start": item["char_start"],
                    "char_end": item["char_end"],
                }
            )
    if not chunks:
        clean, s, e = _trim_span(text, 0, len(text))
        chunks.append(
            {"heading": last_heading, "content": clean, "char_start": s, "char_end": e}
        )
    for index, item in enumerate(chunks):
        item["seq"] = index
    # 保持稳定的字段顺序，方便调试输出。
    return [
        {
            "seq": item["seq"],
            "heading": item["heading"],
            "content": item["content"],
            "char_start": item["char_start"],
            "char_end": item["char_end"],
        }
        for item in chunks
    ]
