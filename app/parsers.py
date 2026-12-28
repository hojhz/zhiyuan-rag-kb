"""各格式文档的文本抽取（纯标准库，不执行外部命令、不访问网络）。

统一入口：parse_bytes(data, filename) -> (text, meta)。
"""

from __future__ import annotations

import io
import json
import logging
import os
import re
import zipfile
import zlib
from dataclasses import dataclass
from html.parser import HTMLParser
from typing import Any, Iterator
from xml.etree import ElementTree as ET

from .chunker import chunk_text  # noqa: F401  (便于调用方从 parsers 一起导入)

logger = logging.getLogger("zhiyuan.parsers")

SUPPORTED_EXTENSIONS = {
    ".txt",
    ".md",
    ".markdown",
    ".rst",
    ".log",
    ".csv",
    ".json",
    ".html",
    ".htm",
    ".docx",
    ".pdf",
}

_SOURCE_TYPES = {
    ".markdown": "md",
    ".htm": "html",
    ".txt": "txt",
    ".md": "md",
    ".rst": "rst",
    ".log": "log",
    ".csv": "csv",
    ".json": "json",
    ".html": "html",
    ".docx": "docx",
    ".pdf": "pdf",
}

PDF_TEXT_ERROR = (
    "PDF 未能提取到文本：可能是扫描件（无文本层）、已加密或使用了不支持的编码，"
    "请先做 OCR 或转换为 TXT 后再导入"
)


class ParseError(Exception):
    def __init__(self, message: str, status: int = 422, code: str = "unprocessable") -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


class UnsupportedTypeError(ParseError):
    def __init__(self, message: str) -> None:
        super().__init__(message, status=415, code="unsupported_type")


# ---------------------------------------------------------------------------
# 纯文本 / Markdown / JSON
# ---------------------------------------------------------------------------


def normalize_plain_text(text: str) -> str:
    text = text.replace("\ufeff", "").replace("\r\n", "\n").replace("\r", "\n")
    text = "\n".join(line.rstrip() for line in text.split("\n"))
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def decode_text(data: bytes) -> str:
    encodings = ["utf-8-sig", "utf-8"]
    if data.startswith(b"\xff\xfe") or data.startswith(b"\xfe\xff"):
        encodings.append("utf-16")
    encodings.extend(["gb18030", "latin-1"])
    for encoding in encodings:
        try:
            return data.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return data.decode("latin-1", errors="replace")


def _parse_plain(data: bytes, ext: str) -> tuple[str, dict[str, Any]]:
    text = decode_text(data)
    if ext == ".json":
        try:
            value = json.loads(text.lstrip("\ufeff"))
        except (ValueError, TypeError):
            pass
        else:
            text = json.dumps(value, ensure_ascii=False, indent=2)
    text = normalize_plain_text(text)
    if not text:
        raise ParseError("文档内容为空")
    return text, {}


# ---------------------------------------------------------------------------
# HTML
# ---------------------------------------------------------------------------

_HTML_SKIP = {"script", "style", "noscript", "svg"}
_HTML_HEADINGS = {"h1": 1, "h2": 2, "h3": 3, "h4": 4, "h5": 5, "h6": 6}
_HTML_BLOCKS = {
    "address",
    "article",
    "aside",
    "blockquote",
    "dd",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "header",
    "hr",
    "main",
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "tbody",
    "tfoot",
    "thead",
    "tr",
    "ul",
}


class _HtmlTextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.blocks: list[str] = []
        self.buf: list[str] = []
        self.prefix = ""
        self.skip_stack: list[str] = []
        self.in_pre = 0

    def _flush(self, *, keep_prefix: bool = False) -> None:
        raw = "".join(self.buf)
        self.buf = []
        prefix = self.prefix
        if not keep_prefix:
            self.prefix = ""
        raw = raw.replace("\r\n", "\n").replace("\r", "\n")
        lines: list[str] = []
        for line in raw.split("\n"):
            clean = re.sub(r"[ \t\f\v]+", " ", line).strip()
            if clean:
                lines.append(clean)
        if not lines:
            return
        text = "\n".join(lines)
        if prefix:
            text = prefix + text
        self.blocks.append(text)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if self.skip_stack:
            if tag in _HTML_SKIP:
                self.skip_stack.append(tag)
            return
        if tag in _HTML_SKIP:
            self._flush()
            self.skip_stack.append(tag)
            return
        if tag in _HTML_HEADINGS:
            self._flush()
            self.prefix = "#" * _HTML_HEADINGS[tag] + " "
        elif tag == "li":
            self._flush()
            self.prefix = "- "
        elif tag == "br":
            self.buf.append("\n")
        elif tag in ("td", "th"):
            if self.buf and not "".join(self.buf).endswith((" ", "\n")):
                self.buf.append(" | ")
        elif tag in _HTML_BLOCKS:
            self._flush()
        if tag == "pre":
            self.in_pre += 1

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if self.skip_stack:
            if tag in _HTML_SKIP:
                try:
                    idx = len(self.skip_stack) - 1 - self.skip_stack[::-1].index(tag)
                    del self.skip_stack[idx:]
                except ValueError:
                    pass
            return
        if tag in _HTML_HEADINGS or tag == "li":
            self._flush()
        elif tag in _HTML_BLOCKS:
            self._flush()
        if tag == "pre":
            self.in_pre = max(0, self.in_pre - 1)

    def handle_data(self, data: str) -> None:
        if self.skip_stack or not data:
            return
        if not self.in_pre:
            data = re.sub(r"\s+", " ", data)
        self.buf.append(data)

    def handle_comment(self, data: str) -> None:
        return

    def unknown_decl(self, data: str) -> None:
        return

    def text(self) -> str:
        self.close()
        self._flush()
        result = "\n\n".join(block for block in self.blocks if block.strip())
        result = re.sub(r"\n{3,}", "\n\n", result)
        return result.strip()


def _parse_html(data: bytes) -> tuple[str, dict[str, Any]]:
    try:
        raw = decode_text(data)
        extractor = _HtmlTextExtractor()
        extractor.feed(raw)
        text = extractor.text()
    except Exception as exc:
        raise ParseError("HTML 解析失败：文件可能已损坏或编码不受支持") from exc
    text = normalize_plain_text(text)
    if not text:
        raise ParseError("文档内容为空")
    return text, {}


# ---------------------------------------------------------------------------
# DOCX
# ---------------------------------------------------------------------------

_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_MAX_DOCX_XML_BYTES = 50 * 1024 * 1024


def _w(tag: str) -> str:
    return f"{{{_W_NS}}}{tag}"


def _docx_style_level(value: str) -> int:
    normalized = re.sub(r"\s+", "", value).lower()
    match = re.fullmatch(r"(?:heading|标题|h)?([1-6])", normalized)
    if match:
        return int(match.group(1))
    return 0


def _docx_heading_level(paragraph: ET.Element) -> int:
    ppr = paragraph.find(_w("pPr"))
    if ppr is None:
        return 0
    style = ppr.find(_w("pStyle"))
    if style is not None:
        level = _docx_style_level(style.get(_w("val")) or "")
        if level:
            return level
    outline = ppr.find(_w("outlineLvl"))
    if outline is not None:
        value = (outline.get(_w("val")) or "").strip()
        if value.isdigit() and 0 <= int(value) <= 5:
            return int(value) + 1
    return 0


def _docx_paragraph_text(paragraph: ET.Element) -> str:
    parts: list[str] = []
    for element in paragraph.iter():
        tag = element.tag
        if tag == _w("t"):
            parts.append(element.text or "")
        elif tag == _w("tab"):
            parts.append(" ")
        elif tag in (_w("br"), _w("cr")):
            parts.append("\n")
    return "".join(parts).replace("\r", "")


def _docx_paragraph_blocks(paragraph: ET.Element) -> list[str]:
    text = _docx_paragraph_text(paragraph)
    if not text.strip():
        return []
    level = _docx_heading_level(paragraph)
    raw_lines = [line.rstrip() for line in text.split("\n")]
    non_empty = [line.strip() for line in raw_lines if line.strip()]
    if not non_empty:
        return []
    if level:
        first = "#" * level + " " + non_empty[0]
        return [first, *non_empty[1:]] if len(non_empty) > 1 else [first]
    joined = "\n".join(raw_lines).strip()
    return [joined] if joined else []


def _docx_table_block(table: ET.Element) -> str:
    rows: list[str] = []
    for row in table.findall(_w("tr")):
        cells: list[str] = []
        for cell in row.findall(_w("tc")):
            cell_texts: list[str] = []
            for paragraph in cell.iter(_w("p")):
                value = " ".join(_docx_paragraph_text(paragraph).split())
                if value:
                    cell_texts.append(value)
            cells.append(" ".join(cell_texts))
        if any(cells):
            rows.append(" | ".join(cells))
    return "\n".join(rows)


def _docx_collect(container: ET.Element, blocks: list[str]) -> None:
    for child in list(container):
        tag = child.tag
        if tag == _w("p"):
            blocks.extend(_docx_paragraph_blocks(child))
        elif tag == _w("tbl"):
            table_text = _docx_table_block(child)
            if table_text:
                blocks.append(table_text)
        elif tag == _w("sdt"):
            content = child.find(_w("sdtContent"))
            if content is not None:
                _docx_collect(content, blocks)
        elif tag in (_w("ins"), _w("smartTag"), _w("customXml")):
            _docx_collect(child, blocks)


def _parse_docx(data: bytes) -> tuple[str, dict[str, Any]]:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            try:
                info = archive.getinfo("word/document.xml")
            except KeyError as exc:
                raise ParseError(
                    "DOCX 解析失败：缺少 word/document.xml，文件可能已损坏"
                ) from exc
            if info.file_size > _MAX_DOCX_XML_BYTES:
                raise ParseError("DOCX 文档过大，无法解析")
            xml_bytes = archive.read(info)
    except ParseError:
        raise
    except (zipfile.BadZipFile, zipfile.LargeZipFile, RuntimeError, OSError, EOFError) as exc:
        raise ParseError(
            "DOCX 解析失败：文件已加密、已损坏或不是有效的 DOCX 文档"
        ) from exc
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise ParseError("DOCX 解析失败：文档 XML 已损坏") from exc
    body = root.find(_w("body"))
    if body is None:
        raise ParseError("DOCX 解析失败：缺少正文内容")
    blocks: list[str] = []
    _docx_collect(body, blocks)
    text = normalize_plain_text("\n\n".join(blocks))
    if not text:
        raise ParseError("文档内容为空")
    return text, {}


# ---------------------------------------------------------------------------
# PDF（纯标准库尽力而为）
# ---------------------------------------------------------------------------

_PDF_WHITESPACE = b"\x00\t\n\x0c\r "
_PDF_DELIMITERS = b"()<>[]{}/%"
_PDF_MAX_OBJECTS = 50000
_PDF_MAX_PAGES = 500
_PDF_MAX_STREAM_RAW = 32 * 1024 * 1024
_PDF_MAX_STREAM_DECODED = 16 * 1024 * 1024
_PDF_TOTAL_DECODED = 96 * 1024 * 1024
_PDF_MAX_CONTENT_PAGE = 16 * 1024 * 1024


class _PdfSyntaxError(Exception):
    pass


@dataclass(frozen=True)
class _PdfRef:
    num: int
    gen: int


@dataclass
class _PdfStream:
    dict: dict[bytes, Any]
    raw: bytes


class _PdfName(str):
    pass


def _pdf_skip_ws(data: bytes, pos: int, end: int) -> int:
    while pos < end:
        c = data[pos]
        if c in _PDF_WHITESPACE:
            pos += 1
        elif c == 37:  # % 注释直到行尾
            lf = data.find(b"\n", pos, end)
            cr = data.find(b"\r", pos, end)
            ends = [value for value in (lf, cr) if value != -1]
            pos = min(ends) if ends else end
        else:
            break
    return pos


def _read_pdf_name(data: bytes, pos: int, end: int) -> tuple[bytes, int]:
    assert data[pos : pos + 1] == b"/"
    p = pos + 1
    out = bytearray()
    while p < end and data[p] not in _PDF_WHITESPACE and data[p] not in _PDF_DELIMITERS:
        if data[p] == 35 and p + 2 < end:
            try:
                value = int(data[p + 1 : p + 3], 16)
            except ValueError:
                out.append(data[p])
                p += 1
            else:
                out.append(value)
                p += 3
        else:
            out.append(data[p])
            p += 1
        if len(out) > 1024 * 1024:
            raise _PdfSyntaxError("名称过长")
    return bytes(out), p


def _read_pdf_hex(data: bytes, pos: int, end: int) -> tuple[bytes, int]:
    assert data[pos : pos + 1] == b"<"
    p = pos + 1
    digits = bytearray()
    closed = False
    while p < end:
        c = data[p]
        if c == 62:  # >
            p += 1
            closed = True
            break
        if c in b"0123456789abcdefABCDEF":
            digits.append(c)
        elif c not in _PDF_WHITESPACE:
            # 容忍少量坏字符，但不把它们当十六进制数字。
            pass
        p += 1
        if len(digits) > 16 * 1024 * 1024:
            raise _PdfSyntaxError("十六进制字符串过长")
    if not closed:
        raise _PdfSyntaxError("十六进制字符串未闭合")
    if len(digits) % 2:
        digits.append(48)
    try:
        return bytes.fromhex(digits.decode("ascii")), p
    except ValueError as exc:
        raise _PdfSyntaxError("非法十六进制字符串") from exc


def _read_pdf_literal(data: bytes, pos: int, end: int) -> tuple[bytes, int]:
    assert data[pos : pos + 1] == b"("
    p = pos + 1
    depth = 1
    out = bytearray()
    escapes = {
        110: 10,  # n
        114: 13,  # r
        116: 9,  # t
        98: 8,  # b
        102: 12,  # f
        40: 40,  # (
        41: 41,  # )
        92: 92,  # \
    }
    while p < end:
        c = data[p]
        if c == 92:  # 反斜杠转义
            p += 1
            if p >= end:
                break
            e = data[p]
            if e in escapes:
                out.append(escapes[e])
                p += 1
            elif 48 <= e <= 55:  # 1~3 位八进制
                value = 0
                count = 0
                while count < 3 and p < end and 48 <= data[p] <= 55:
                    value = value * 8 + (data[p] - 48)
                    p += 1
                    count += 1
                out.append(value & 0xFF)
            elif e == 13:  # 续行
                p += 1
                if p < end and data[p] == 10:
                    p += 1
            elif e == 10:
                p += 1
            else:
                out.append(e)
                p += 1
        elif c == 40:  # 嵌套 (
            depth += 1
            out.append(c)
            p += 1
        elif c == 41:
            depth -= 1
            p += 1
            if depth == 0:
                break
            out.append(c)
        elif c == 13:  # 字面量里的 CR / CRLF 归一为 LF
            p += 1
            if p < end and data[p] == 10:
                p += 1
            out.append(10)
        else:
            out.append(c)
            p += 1
        if len(out) > 16 * 1024 * 1024:
            raise _PdfSyntaxError("字符串过长")
    if depth != 0:
        raise _PdfSyntaxError("字面量字符串未闭合")
    return bytes(out), p


class _PdfValueParser:
    def __init__(self, data: bytes, pos: int = 0, end: int | None = None, max_depth: int = 60) -> None:
        self.data = data
        self.pos = pos
        self.end = len(data) if end is None else min(end, len(data))
        self.max_depth = max_depth

    def skip_ws(self) -> None:
        self.pos = _pdf_skip_ws(self.data, self.pos, self.end)

    def parse_value(self, depth: int = 0) -> Any:
        if depth > self.max_depth:
            raise _PdfSyntaxError("嵌套过深")
        self.skip_ws()
        if self.pos >= self.end:
            return None
        data = self.data
        p = self.pos
        c = data[p]
        if c == 60:  # <
            if p + 1 < self.end and data[p + 1] == 60:
                return self._parse_dict(depth)
            value, self.pos = _read_pdf_hex(data, p, self.end)
            return value
        if c == 40:  # (
            value, self.pos = _read_pdf_literal(data, p, self.end)
            return value
        if c == 91:  # [
            return self._parse_array(depth)
        if c == 47:  # /
            value, self.pos = _read_pdf_name(data, p, self.end)
            return value
        if c in b"+-.0123456789":
            return self._parse_number_or_ref()
        if c in b"]>":
            raise _PdfSyntaxError("意外的结束符")
        start = p
        while (
            p < self.end
            and data[p] not in _PDF_WHITESPACE
            and data[p] not in _PDF_DELIMITERS
        ):
            p += 1
        if p == start:
            raise _PdfSyntaxError("非法字符")
        word = data[start:p]
        self.pos = p
        if word == b"true":
            return True
        if word == b"false":
            return False
        if word == b"null":
            return None
        return None

    def _parse_dict(self, depth: int) -> dict[bytes, Any]:
        data = self.data
        self.pos += 2
        result: dict[bytes, Any] = {}
        while True:
            self.skip_ws()
            if self.pos + 1 < self.end and data[self.pos : self.pos + 2] == b">>":
                self.pos += 2
                return result
            if self.pos >= self.end:
                raise _PdfSyntaxError("字典未闭合")
            key, self.pos = _read_pdf_name(data, self.pos, self.end)
            self.skip_ws()
            value = self.parse_value(depth + 1)
            result[key] = value
            if len(result) > 100000:
                raise _PdfSyntaxError("字典过大")

    def _parse_array(self, depth: int) -> list[Any]:
        data = self.data
        self.pos += 1
        result: list[Any] = []
        while True:
            self.skip_ws()
            if self.pos >= self.end:
                raise _PdfSyntaxError("数组未闭合")
            if data[self.pos] == 93:  # ]
                self.pos += 1
                return result
            result.append(self.parse_value(depth + 1))
            if len(result) > 100000:
                raise _PdfSyntaxError("数组过大")

    def _parse_number_or_ref(self) -> Any:
        data = self.data
        end = self.end
        start = self.pos
        p = start
        while p < end and data[p] in b"+-.0123456789":
            p += 1
        token = data[start:p]
        if not token:
            raise _PdfSyntaxError("非法数字")
        try:
            if b"." in token:
                number: int | float = float(token)
                is_integer = False
            else:
                number = int(token)
                is_integer = True
        except (ValueError, OverflowError) as exc:
            raise _PdfSyntaxError("非法数字") from exc
        self.pos = p
        if is_integer and number >= 0:
            save = self.pos
            q = _pdf_skip_ws(data, save, end)
            while q < end and 48 <= data[q] <= 57:
                q += 1
            if q > _pdf_skip_ws(data, save, end):
                generation = int(data[_pdf_skip_ws(data, save, end) : q])
                rpos = _pdf_skip_ws(data, q, end)
                if rpos < end and data[rpos] == 82:  # R
                    after = rpos + 1
                    if (
                        after >= end
                        or data[after] in _PDF_WHITESPACE
                        or data[after] in _PDF_DELIMITERS
                    ):
                        self.pos = after
                        return _PdfRef(int(number), generation)
            self.pos = save
        return number


def _flate_decompress(data: bytes, limit: int) -> bytes | None:
    for wbits in (15, -15):
        try:
            decompressor = zlib.decompressobj(wbits)
            out = decompressor.decompress(data, limit + 1)
            if len(out) > limit:
                return None
            tail = decompressor.flush(limit + 1 - len(out))
            if len(out) + len(tail) > limit:
                return None
            return out + tail
        except (zlib.error, OverflowError, MemoryError):
            continue
    return None


def _ascii_hex_decode(data: bytes, limit: int) -> bytes | None:
    cleaned = bytearray()
    for c in data:
        if c == 62:  # >
            break
        if c not in _PDF_WHITESPACE:
            cleaned.append(c)
        if len(cleaned) > limit * 2 + 2:
            return None
    if len(cleaned) % 2:
        cleaned.append(48)
    try:
        result = bytes.fromhex(cleaned.decode("ascii"))
    except (ValueError, UnicodeDecodeError):
        return None
    return result if len(result) <= limit else None


def _decode_simple_byte(value: int) -> str:
    if value == 0:
        return ""
    try:
        return bytes([value]).decode("cp1252", errors="ignore")
    except Exception:
        return ""


@dataclass
class _PdfFont:
    cmap: dict[int, str] | None
    code_lengths: list[int]
    is_type0: bool

    def decode(self, raw: bytes) -> str:
        if self.cmap:
            lengths = self.code_lengths or [1]
            out: list[str] = []
            index = 0
            size = len(raw)
            while index < size:
                matched = False
                for length in lengths:
                    if index + length <= size:
                        code = int.from_bytes(raw[index : index + length], "big")
                        value = self.cmap.get(code)
                        if value is not None:
                            out.append(value)
                            index += length
                            matched = True
                            break
                if matched:
                    continue
                fallback_len = lengths[0] if index + lengths[0] <= size else 1
                if not self.is_type0:
                    out.append(_decode_simple_byte(raw[index]))
                index += fallback_len
            return "".join(out)
        if self.is_type0:
            return ""
        return "".join(_decode_simple_byte(b) for b in raw)


def _cmap_hex(text: str) -> bytes:
    cleaned = re.sub(r"[^0-9A-Fa-f]", "", text)
    if len(cleaned) % 2:
        cleaned += "0"
    try:
        return bytes.fromhex(cleaned)
    except ValueError:
        return b""


def _decode_utf16_hex(value: bytes) -> str:
    if not value:
        return ""
    try:
        return value.decode("utf-16-be", errors="ignore")
    except Exception:
        return ""


def _parse_tounicode(raw: bytes) -> tuple[dict[int, str], set[int]]:
    # 真实 ToUnicode CMap 通常几 KB；对异常大的流截断，避免正则回溯拖慢请求。
    raw = raw[: 4 * 1024 * 1024]
    text = raw.decode("latin-1", errors="ignore")
    cmap: dict[int, str] = {}
    lengths: set[int] = set()
    max_entries = 200000

    def put(code: int, length: int, destination: str) -> None:
        if len(cmap) < max_entries and length > 0:
            cmap[code] = destination
            lengths.add(length)

    for block in re.finditer(r"beginbfchar\s*(.*?)\s*endbfchar", text, re.S):
        for pair in re.finditer(
            r"<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>", block.group(1)
        ):
            source = _cmap_hex(pair.group(1))
            destination = _cmap_hex(pair.group(2))
            if 1 <= len(source) <= 4:
                put(int.from_bytes(source, "big"), len(source), _decode_utf16_hex(destination))

    pattern = re.compile(
        r"<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(?:<([0-9A-Fa-f\s]+)>|\[(.*?)\])",
        re.S,
    )
    for block in re.finditer(r"beginbfrange\s*(.*?)\s*endbfrange", text, re.S):
        for match in pattern.finditer(block.group(1)):
            start_bytes = _cmap_hex(match.group(1))
            end_bytes = _cmap_hex(match.group(2))
            if not (1 <= len(start_bytes) <= 4) or len(start_bytes) != len(end_bytes):
                continue
            start = int.from_bytes(start_bytes, "big")
            end = int.from_bytes(end_bytes, "big")
            if end < start:
                continue
            count = min(end - start + 1, 65536, max_entries - len(cmap))
            if match.group(3) is not None:
                destination = _cmap_hex(match.group(3))
                if not destination:
                    continue
                base = int.from_bytes(destination, "big")
                byte_len = len(destination)
                for offset in range(count):
                    value = base + offset
                    if value.bit_length() > byte_len * 8:
                        break
                    put(
                        start + offset,
                        len(start_bytes),
                        _decode_utf16_hex(value.to_bytes(byte_len, "big")),
                    )
            else:
                array = re.findall(r"<([0-9A-Fa-f\s]+)>", match.group(4) or "")
                for offset, item in enumerate(array[:count]):
                    put(
                        start + offset,
                        len(start_bytes),
                        _decode_utf16_hex(_cmap_hex(item)),
                    )
    return cmap, lengths


class _PdfDocument:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.objects: dict[int, Any] = {}
        self.decoded_budget = 0
        self.encrypted = False
        self._stream_cache: dict[int, bytes | None] = {}
        self._font_cache: dict[Any, _PdfFont] = {}
        self._scan_objects()
        self._load_object_streams()
        self._check_encryption()

    def resolve(self, value: Any, depth: int = 0) -> Any:
        while isinstance(value, _PdfRef) and depth < 32:
            value = self.objects.get(value.num)
            depth += 1
        return value

    def _scan_objects(self) -> None:
        data = self.data
        size = len(data)
        header = data.find(b"%PDF-", 0, 1024)
        if header < 0:
            raise ParseError("PDF 解析失败：文件不是有效的 PDF 文档")
        header_re = re.compile(
            rb"(?<![0-9])([0-9]{1,10})[ \t\r\n]+([0-9]{1,5})[ \t\r\n]+obj\b"
        )
        pos = header
        while pos < size and len(self.objects) < _PDF_MAX_OBJECTS:
            match = header_re.search(data, pos)
            if not match:
                break
            try:
                num = int(match.group(1))
                parser = _PdfValueParser(data, match.end())
                value = parser.parse_value()
                parser.skip_ws()
                next_pos = parser.pos
                if (
                    isinstance(value, dict)
                    and data.startswith(b"stream", parser.pos)
                    and parser.pos + 6 < size
                    and data[parser.pos + 6] in (13, 10)
                ):
                    stream_start = parser.pos + 6
                    if data[stream_start : stream_start + 2] == b"\r\n":
                        stream_start += 2
                    elif data[stream_start : stream_start + 1] in (b"\r", b"\n"):
                        stream_start += 1
                    length = value.get(b"Length")
                    if (
                        isinstance(length, int)
                        and not isinstance(length, bool)
                        and length >= 0
                    ):
                        if length > _PDF_MAX_STREAM_RAW:
                            raw = b""
                            after = stream_start
                        else:
                            raw = data[stream_start : stream_start + length]
                            if len(raw) != length:
                                raise _PdfSyntaxError("流长度不足")
                            after = stream_start + length
                    else:
                        endstream = data.find(
                            b"endstream",
                            stream_start,
                            min(size, stream_start + _PDF_MAX_STREAM_RAW + 16),
                        )
                        if endstream < 0:
                            raw = b""
                            after = min(size, stream_start)
                        else:
                            raw = data[stream_start:endstream]
                            if raw.endswith(b"\r\n"):
                                raw = raw[:-2]
                            elif raw.endswith((b"\r", b"\n")):
                                raw = raw[:-1]
                            after = endstream + 9
                    endobj = data.find(b"endobj", after, min(size, after + 8192))
                    next_pos = endobj + 6 if endobj != -1 else after
                    self.objects[num] = _PdfStream(value, raw)
                else:
                    # 普通对象通常几 KB 内就是 endobj；限制搜索窗口，避免畸形输入
                    # 中“很多 obj 但没有 endobj”导致反复扫描大段数据。
                    endobj = data.find(b"endobj", parser.pos, min(size, parser.pos + 64 * 1024))
                    next_pos = endobj + 6 if endobj != -1 else parser.pos
                    self.objects[num] = value
                pos = max(next_pos, match.end())
            except (_PdfSyntaxError, ValueError, RecursionError, IndexError, OverflowError):
                pos = match.end()

    def _load_object_streams(self) -> None:
        for _, obj in list(self.objects.items()):
            if len(self.objects) >= _PDF_MAX_OBJECTS:
                break
            if not isinstance(obj, _PdfStream):
                continue
            if self.resolve(obj.dict.get(b"Type")) != b"ObjStm":
                continue
            decoded = self.decode_stream(obj)
            if not decoded:
                continue
            count = self.resolve(obj.dict.get(b"N"))
            first = self.resolve(obj.dict.get(b"First"))
            if not isinstance(count, int) or not isinstance(first, int):
                continue
            count = max(0, min(count, 50000))
            if first < 0 or first > len(decoded):
                continue
            parts = decoded[:first].split()
            count = min(count, len(parts) // 2)
            for index in range(count):
                try:
                    obj_num = int(parts[index * 2])
                    offset = int(parts[index * 2 + 1])
                    start = first + offset
                    if obj_num <= 0 or start < 0 or start >= len(decoded):
                        continue
                    if obj_num in self.objects:
                        continue
                    parser = _PdfValueParser(decoded, start)
                    value = parser.parse_value()
                    self.objects[obj_num] = value
                except (_PdfSyntaxError, ValueError, IndexError, OverflowError, RecursionError):
                    continue

    def _check_encryption(self) -> None:
        for match in re.finditer(rb"trailer\s*<<", self.data):
            try:
                parser = _PdfValueParser(self.data, match.end() - 2)
                value = parser.parse_value()
                if isinstance(value, dict) and b"Encrypt" in value:
                    self.encrypted = True
                    break
            except (_PdfSyntaxError, RecursionError, IndexError):
                continue
        if not self.encrypted:
            for obj in self.objects.values():
                mapping = obj.dict if isinstance(obj, _PdfStream) else obj
                if not isinstance(mapping, dict):
                    continue
                if self.resolve(mapping.get(b"Type")) == b"XRef" and b"Encrypt" in mapping:
                    self.encrypted = True
                    break
        if not self.encrypted and re.search(
            rb"/Encrypt\s*(?:[0-9]+\s+[0-9]+\s+R|<<)", self.data
        ):
            self.encrypted = True

    def decode_stream(self, stream: _PdfStream) -> bytes | None:
        key = id(stream)
        if key in self._stream_cache:
            return self._stream_cache[key]
        filters = self.resolve(stream.dict.get(b"Filter"))
        data = stream.raw
        if len(data) > _PDF_MAX_STREAM_RAW:
            self._stream_cache[key] = None
            return None
        if filters is not None:
            if isinstance(filters, bytes):
                filter_list = [filters]
            elif isinstance(filters, list):
                filter_list = [self.resolve(item) for item in filters]
            else:
                self._stream_cache[key] = None
                return None
            for item in filter_list:
                item = self.resolve(item)
                if item in (b"FlateDecode", b"Fl"):
                    limit = min(
                        _PDF_MAX_STREAM_DECODED,
                        _PDF_TOTAL_DECODED - self.decoded_budget,
                    )
                    if limit <= 0:
                        self._stream_cache[key] = None
                        return None
                    decoded = _flate_decompress(data, limit)
                    if decoded is None:
                        self._stream_cache[key] = None
                        return None
                    self.decoded_budget += len(decoded)
                    data = decoded
                elif item in (b"ASCIIHexDecode", b"AHx"):
                    limit = min(
                        _PDF_MAX_STREAM_DECODED,
                        _PDF_TOTAL_DECODED - self.decoded_budget,
                    )
                    if limit <= 0:
                        self._stream_cache[key] = None
                        return None
                    decoded = _ascii_hex_decode(data, limit)
                    if decoded is None:
                        self._stream_cache[key] = None
                        return None
                    self.decoded_budget += len(decoded)
                    data = decoded
                else:
                    self._stream_cache[key] = None
                    return None
        if len(data) > _PDF_MAX_STREAM_DECODED:
            self._stream_cache[key] = None
            return None
        self._stream_cache[key] = data
        return data

    def _collect_pages(self) -> list[tuple[dict[bytes, Any], Any]]:
        page_objects: list[tuple[int, dict[bytes, Any]]] = []
        for num, obj in self.objects.items():
            mapping = obj.dict if isinstance(obj, _PdfStream) else obj
            if isinstance(mapping, dict) and self.resolve(mapping.get(b"Type")) == b"Page":
                page_objects.append((num, mapping))
        page_objects.sort(key=lambda item: item[0])
        if len(page_objects) > _PDF_MAX_PAGES:
            raise ParseError("PDF 页数超过上限（500 页），请拆分后导入")
        pages: list[tuple[dict[bytes, Any], Any]] = []
        root = None
        for obj in self.objects.values():
            mapping = obj.dict if isinstance(obj, _PdfStream) else obj
            if isinstance(mapping, dict) and self.resolve(mapping.get(b"Type")) == b"Catalog":
                root = mapping
                break
        visited: set[Any] = set()
        exceeded = False

        def walk(node: Any, inherited_resources: Any, depth: int) -> None:
            nonlocal exceeded
            if depth > 64 or exceeded:
                return
            obj = self.resolve(node)
            mapping = obj.dict if isinstance(obj, _PdfStream) else obj
            if not isinstance(mapping, dict):
                return
            node_type = self.resolve(mapping.get(b"Type"))
            resources = mapping.get(b"Resources", inherited_resources)
            if node_type == b"Page":
                pages.append((mapping, resources))
                if len(pages) > _PDF_MAX_PAGES:
                    exceeded = True
                return
            if node_type == b"Pages":
                key = node.num if isinstance(node, _PdfRef) else id(mapping)
                if key in visited:
                    return
                visited.add(key)
                kids = self.resolve(mapping.get(b"Kids"))
                if isinstance(kids, list):
                    for kid in kids:
                        walk(kid, resources, depth + 1)

        if root is not None:
            walk(root.get(b"Pages"), None, 0)
        if exceeded:
            raise ParseError("PDF 页数超过上限（500 页），请拆分后导入")
        if not pages:
            pages = [(mapping, mapping.get(b"Resources")) for _, mapping in page_objects]
        return pages

    def _load_font(self, reference: Any) -> _PdfFont:
        cache_key: Any
        if isinstance(reference, _PdfRef):
            cache_key = ("ref", reference.num)
        else:
            cache_key = ("obj", id(reference))
        if cache_key in self._font_cache:
            return self._font_cache[cache_key]
        obj = self.resolve(reference)
        mapping = obj.dict if isinstance(obj, _PdfStream) else obj
        font = _PdfFont(None, [], False)
        if isinstance(mapping, dict):
            subtype = self.resolve(mapping.get(b"Subtype"))
            is_type0 = subtype == b"Type0"
            to_unicode = self.resolve(mapping.get(b"ToUnicode"))
            if isinstance(to_unicode, _PdfStream):
                raw = self.decode_stream(to_unicode)
                if raw:
                    cmap, lengths = _parse_tounicode(raw)
                    if cmap:
                        font = _PdfFont(cmap, sorted(lengths), is_type0)
                    elif is_type0:
                        font = _PdfFont(None, [], True)
                elif is_type0:
                    font = _PdfFont(None, [], True)
            elif is_type0:
                font = _PdfFont(None, [], True)
        self._font_cache[cache_key] = font
        return font

    def _page_fonts(self, resources_value: Any) -> dict[bytes, _PdfFont]:
        resources = self.resolve(resources_value)
        if isinstance(resources, _PdfStream):
            resources = resources.dict
        if not isinstance(resources, dict):
            return {}
        font_dict = self.resolve(resources.get(b"Font"))
        if not isinstance(font_dict, dict):
            return {}
        fonts: dict[bytes, _PdfFont] = {}
        for name, reference in font_dict.items():
            if not isinstance(name, bytes):
                continue
            fonts[name] = self._load_font(reference)
        return fonts

    def _extract_page(self, page: dict[bytes, Any], resources: Any) -> str:
        contents = self.resolve(page.get(b"Contents"))
        streams: list[_PdfStream] = []
        if isinstance(contents, _PdfStream):
            streams.append(contents)
        elif isinstance(contents, list):
            for item in contents:
                item = self.resolve(item)
                if isinstance(item, _PdfStream):
                    streams.append(item)
        fonts = self._page_fonts(resources)
        chunks: list[bytes] = []
        total = 0
        for stream in streams:
            decoded = self.decode_stream(stream)
            if not decoded:
                continue
            remaining = _PDF_MAX_CONTENT_PAGE - total
            if remaining <= 0:
                break
            piece = decoded[:remaining]
            chunks.append(piece)
            total += len(piece)
        if not chunks:
            return ""
        return _extract_pdf_content_text(b"\n".join(chunks), fonts)

    def extract_text(self) -> str:
        pages = self._collect_pages()
        texts: list[str] = []
        for page, resources in pages:
            try:
                text = self._extract_page(page, resources)
            except (_PdfSyntaxError, ValueError, IndexError, OverflowError, RecursionError):
                text = ""
            if text.strip():
                texts.append(text.strip())
        return "\n\n".join(texts)


def _skip_content_dict(data: bytes, pos: int, end: int) -> int:
    """跳过内容流中的内联字典 << ... >>。"""
    p = pos + 2
    depth = 1
    while p < end and depth > 0:
        c = data[p]
        if c == 40:
            try:
                _, p = _read_pdf_literal(data, p, end)
            except _PdfSyntaxError:
                return end
            continue
        if c == 60:
            if p + 1 < end and data[p + 1] == 60:
                depth += 1
                p += 2
            else:
                try:
                    _, p = _read_pdf_hex(data, p, end)
                except _PdfSyntaxError:
                    return end
            continue
        if c == 62 and p + 1 < end and data[p + 1] == 62:
            depth -= 1
            p += 2
            continue
        p += 1
    return p


def _read_content_array(data: bytes, pos: int, end: int, depth: int = 0) -> tuple[list[Any], int]:
    if depth > 30:
        raise _PdfSyntaxError("内容数组嵌套过深")
    result: list[Any] = []
    p = pos
    while p < end:
        p = _pdf_skip_ws(data, p, end)
        if p >= end:
            return result, p
        c = data[p]
        if c == 93:  # ]
            return result, p + 1
        if c == 40:
            value, p = _read_pdf_literal(data, p, end)
            result.append(value)
        elif c == 60:
            if p + 1 < end and data[p + 1] == 60:
                p = _skip_content_dict(data, p, end)
            else:
                value, p = _read_pdf_hex(data, p, end)
                result.append(value)
        elif c == 91:
            nested, p = _read_content_array(data, p + 1, end, depth + 1)
            result.append(nested)
        elif c == 47:
            name, p = _read_pdf_name(data, p, end)
            result.append(_PdfName(name.decode("latin-1", errors="ignore")))
        elif c in b"+-.0123456789":
            start = p
            while p < end and data[p] in b"+-.0123456789":
                p += 1
            token = data[start:p].decode("ascii", errors="ignore")
            try:
                result.append(float(token) if "." in token else int(token))
            except ValueError:
                pass
        else:
            start = p
            while (
                p < end
                and data[p] not in _PDF_WHITESPACE
                and data[p] not in _PDF_DELIMITERS
            ):
                p += 1
            if p == start:
                p += 1
            else:
                word = data[start:p]
                result.append(_PdfName(word.decode("latin-1", errors="ignore")))
        if len(result) > 100000:
            raise _PdfSyntaxError("内容数组过大")
    return result, p


def _iter_content_tokens(data: bytes) -> Iterator[tuple[str, Any]]:
    end = len(data)
    pos = 0
    while pos < end:
        try:
            pos = _pdf_skip_ws(data, pos, end)
        except Exception:
            break
        if pos >= end:
            break
        c = data[pos]
        try:
            if c == 40:
                value, pos = _read_pdf_literal(data, pos, end)
                yield "str", value
            elif c == 60:
                if pos + 1 < end and data[pos + 1] == 60:
                    pos = _skip_content_dict(data, pos, end)
                    yield "other", None
                else:
                    value, pos = _read_pdf_hex(data, pos, end)
                    yield "str", value
            elif c == 91:
                value, pos = _read_content_array(data, pos + 1, end)
                yield "array", value
            elif c == 47:
                name, pos = _read_pdf_name(data, pos, end)
                yield "name", _PdfName(name.decode("latin-1", errors="ignore"))
            elif c in b"+-.0123456789":
                start = pos
                while pos < end and data[pos] in b"+-.0123456789":
                    pos += 1
                token = data[start:pos].decode("ascii", errors="ignore")
                yield "num", (float(token) if "." in token else int(token))
            elif c in b"]>":
                pos += 1
            else:
                start = pos
                while (
                    pos < end
                    and data[pos] not in _PDF_WHITESPACE
                    and data[pos] not in _PDF_DELIMITERS
                ):
                    pos += 1
                if pos == start:
                    pos += 1
                else:
                    yield "op", data[start:pos]
        except (_PdfSyntaxError, ValueError, IndexError, OverflowError, RecursionError):
            # 内容流局部损坏时尽量保留此前/此后可读的文本。
            pos += 1


def _normalize_pdf_text(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    text = "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)
    lines: list[str] = []
    pending_blank = False
    for raw_line in text.split("\n"):
        line = re.sub(r"[ \t\f\v]+", " ", raw_line).strip()
        if line:
            if pending_blank and lines:
                lines.append("")
            lines.append(line)
            pending_blank = False
        else:
            pending_blank = True
    return "\n".join(lines).strip()


def _extract_pdf_content_text(content: bytes, fonts: dict[bytes, _PdfFont]) -> str:
    operands: list[Any] = []
    out: list[str] = []
    current_font: _PdfFont | None = None
    font_size = 12.0
    last_tm: tuple[float, float] | None = None

    def newline() -> None:
        if out and out[-1] != "\n":
            out.append("\n")

    def add_space() -> None:
        if out and out[-1] not in (" ", "\n"):
            out.append(" ")

    def show(raw: bytes) -> None:
        if current_font is not None:
            value = current_font.decode(raw)
        else:
            value = "".join(_decode_simple_byte(b) for b in raw)
        if value:
            out.append(value)

    for kind, value in _iter_content_tokens(content):
        if kind != "op":
            operands.append(value)
            if len(operands) > 4096:
                operands = operands[-4096:]
            continue
        op = value
        try:
            if op == b"BT":
                last_tm = None
            elif op == b"ET":
                newline()
            elif op == b"Tf":
                if (
                    len(operands) >= 2
                    and isinstance(operands[-2], _PdfName)
                    and isinstance(operands[-1], (int, float))
                    and not isinstance(operands[-1], bool)
                ):
                    font_name = operands[-2].encode("latin-1", errors="ignore")
                    current_font = fonts.get(font_name)
                    font_size = float(operands[-1])
            elif op == b"Tj":
                if operands and isinstance(operands[-1], (bytes, bytearray)):
                    show(operands[-1])
            elif op == b"'":
                newline()
                if operands and isinstance(operands[-1], (bytes, bytearray)):
                    show(operands[-1])
            elif op == b'"':
                newline()
                if operands and isinstance(operands[-1], (bytes, bytearray)):
                    show(operands[-1])
            elif op == b"TJ":
                if operands and isinstance(operands[-1], list):
                    for item in operands[-1]:
                        if isinstance(item, (bytes, bytearray)):
                            show(item)
                        elif isinstance(item, (int, float)) and not isinstance(item, bool):
                            if item < -180:
                                add_space()
            elif op in (b"Td", b"TD"):
                if (
                    len(operands) >= 2
                    and isinstance(operands[-2], (int, float))
                    and isinstance(operands[-1], (int, float))
                ):
                    tx = float(operands[-2])
                    ty = float(operands[-1])
                    if abs(ty) > 0.1:
                        newline()
                    elif abs(tx) > max(10.0, abs(font_size) * 1.5):
                        add_space()
            elif op == b"Tm":
                if (
                    len(operands) >= 6
                    and all(
                        isinstance(item, (int, float)) and not isinstance(item, bool)
                        for item in operands[-6:]
                    )
                ):
                    e = float(operands[-2])
                    f = float(operands[-1])
                    if last_tm is not None:
                        last_e, last_f = last_tm
                        if abs(f - last_f) > 0.5:
                            newline()
                        elif abs(e - last_e) > max(10.0, abs(font_size) * 1.5):
                            add_space()
                    last_tm = (e, f)
            elif op == b"T*":
                newline()
        finally:
            operands.clear()
    return _normalize_pdf_text("".join(out))


def _parse_pdf(data: bytes) -> tuple[str, dict[str, Any]]:
    if len(data) > 24 * 1024 * 1024:
        raise ParseError("PDF 文件过大，无法解析")
    try:
        document = _PdfDocument(data)
        if document.encrypted:
            raise ParseError(PDF_TEXT_ERROR)
        text = document.extract_text()
    except ParseError:
        raise
    except Exception as exc:
        logger.warning("PDF 解析异常：%s", exc)
        raise ParseError("PDF 解析失败：文件可能已损坏或包含不支持的格式") from exc
    valid_chars = sum(1 for ch in text if not ch.isspace() and ch != "\ufffd")
    if valid_chars < 20:
        raise ParseError(PDF_TEXT_ERROR)
    return text, {}


# ---------------------------------------------------------------------------
# 统一入口
# ---------------------------------------------------------------------------


def normalize_filename(filename: str) -> str:
    """只保留 basename，兼容 Windows 反斜杠、路径穿越与空文件名。"""
    name = (filename or "").replace("\\", "/")
    name = name.rsplit("/", 1)[-1]
    name = name.replace("\x00", "").strip()
    return name


def extension_of(filename: str) -> str:
    return os.path.splitext(normalize_filename(filename))[1].lower()


def derive_title(text: str, filename: str) -> str:
    in_fence = False
    for line in text.splitlines():
        stripped = line.lstrip()
        if stripped.startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence and line.startswith("# "):
            candidate = line[2:].strip().rstrip("#").strip()
            if candidate:
                return candidate[:120]
    base = normalize_filename(filename)
    stem = os.path.splitext(base)[0].strip()
    return (stem or "未命名文档")[:120]


def parse_bytes(data: bytes, filename: str) -> tuple[str, dict[str, Any]]:
    """按扩展名解析文件内容。不支持的类型抛 UnsupportedTypeError(415)。"""
    if not isinstance(data, (bytes, bytearray)):
        raise ParseError("文件内容必须是字节")
    raw = bytes(data)
    ext = extension_of(filename)
    if ext not in SUPPORTED_EXTENSIONS:
        shown = ext if ext else "（无扩展名）"
        raise UnsupportedTypeError(f"不支持的文件类型：{shown}")
    if not raw:
        raise ParseError("文档内容为空")
    if ext == ".docx":
        text, meta = _parse_docx(raw)
    elif ext == ".pdf":
        text, meta = _parse_pdf(raw)
    elif ext in (".html", ".htm"):
        text, meta = _parse_html(raw)
    else:
        text, meta = _parse_plain(raw, ext)
    if not text.strip():
        raise ParseError("文档内容为空")
    meta = dict(meta or {})
    meta["source_type"] = _SOURCE_TYPES.get(ext, ext[1:])
    meta["extension"] = ext
    return text, meta
