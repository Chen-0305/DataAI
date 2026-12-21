"""Read business-document text locally, without starting Office."""

import re
from io import BytesIO
from pathlib import Path
from struct import error as StructError, unpack_from
from xml.etree import ElementTree as XML
from zipfile import BadZipFile, ZipFile


MAX_TEXT_CHARS = 200_000
MAX_PDF_PAGES = 300
MAX_PDF_PAGE_STREAM = 12 * 1024 * 1024
MAX_WORD_XML = 12 * 1024 * 1024
OLE_SIGNATURE = bytes.fromhex("D0 CF 11 E0 A1 B1 1A E1")
WORD_NS = {
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
}
Section = tuple[str | None, str]


def extract_text(payload):
    if payload.startswith((b"\xff\xfe", b"\xfe\xff")):
        encodings = ("utf-16",)
    else:
        encodings = ("utf-8-sig", "gb18030")
    for encoding in encodings:
        try:
            text = payload.decode(encoding)
        except UnicodeDecodeError:
            continue
        if "\x00" not in text:
            return [(None, text)]
    raise ValueError("文本文件需要使用 UTF-8、带 BOM 的 UTF-16 或 GB18030 编码。")


def extract_pdf(payload):
    try:
        from pypdf import PdfReader
        from pypdf.errors import PyPdfError
    except ModuleNotFoundError:
        raise ValueError("当前环境缺少 PDF 解析依赖，请安装项目的 requirements.txt。") from None

    if b"%PDF-" not in payload[:1024]:
        raise ValueError("该文件不是有效的 PDF。")
    sections = []
    length = 0
    try:
        reader = PdfReader(BytesIO(payload), root_object_recovery_limit=2_000)
        if reader.is_encrypted:
            raise ValueError("PDF 已加密，请先解密后再导入。")
        if len(reader.pages) > MAX_PDF_PAGES:
            raise ValueError(f"PDF 超过 {MAX_PDF_PAGES} 页，请拆分后导入。")
        for number, page in enumerate(reader.pages, 1):
            content = page.get_contents()
            if content and len(content.get_data()) > MAX_PDF_PAGE_STREAM:
                raise ValueError(f"PDF 第 {number} 页内容过大，请简化该页后再导入。")
            text = (page.extract_text() or "").strip()
            if text:
                length += len(text)
                if length > MAX_TEXT_CHARS:
                    raise ValueError("提取的文字超过 20 万字符，请拆分文件。")
                sections.append((f"第 {number} 页", text))
    except (PyPdfError, OSError, RecursionError, IndexError, KeyError, TypeError, NotImplementedError):
        raise ValueError("PDF 结构损坏或采用了当前无法读取的编码。") from None
    if not sections:
        raise ValueError("PDF 没有可提取的文字层，扫描件需要先做 OCR。")
    return sections


class NoDoctype(XML.TreeBuilder):
    def doctype(self, name, pubid, system):
        raise ValueError("DOCX 含有 DTD 声明，无法导入。")


def paragraph_text(paragraph, tag):
    text = []

    def visit(node):
        if node.tag in (tag("del"), tag("moveFrom"), tag("drawing"), tag("pict")):
            return
        if node.tag == tag("t"):
            text.append(node.text or "")
        elif node.tag == tag("tab"):
            text.append("\t")
        elif node.tag in (tag("br"), tag("cr")):
            text.append("\n")
        for child in node:
            visit(child)

    visit(paragraph)
    return "".join(text).strip()


def document_blocks(container, tag):
    for node in container:
        if node.tag == tag("p"):
            value = paragraph_text(node, tag)
            if value:
                yield value
        elif node.tag == tag("tbl"):
            for row in node.findall(tag("tr")):
                cells = [" / ".join(document_blocks(cell, tag)) for cell in row.findall(tag("tc"))]
                if any(cells):
                    yield "\t".join(cells)
        elif node.tag == tag("sdt"):
            section = node.find(tag("sdtContent"))
            if section is not None:
                yield from document_blocks(section, tag)
        elif node.tag in (tag("customXml"), tag("ins"), tag("moveTo")):
            yield from document_blocks(node, tag)


def extract_docx(payload):
    if payload.startswith(OLE_SIGNATURE):
        raise ValueError("DOCX 可能已加密或实际为旧版 DOC，请核对格式和密码保护设置。")
    try:
        with ZipFile(BytesIO(payload)) as package:
            part = package.getinfo("word/document.xml")
            if part.file_size > MAX_WORD_XML:
                raise ValueError("DOCX 的正文过大，请拆分文件后再导入。")
            with package.open(part) as stream:
                body_xml = stream.read(MAX_WORD_XML + 1)
        if len(body_xml) > MAX_WORD_XML:
            raise ValueError("DOCX 的正文过大，请拆分文件后再导入。")
        root = XML.fromstring(body_xml, parser=XML.XMLParser(target=NoDoctype()))
        namespace, _, local_name = root.tag.removeprefix("{").partition("}")
        if namespace not in WORD_NS or local_name != "document":
            raise ValueError("DOCX 没有可识别的正文。")

        def tag(local):
            return f"{{{namespace}}}{local}"

        body = root.find(tag("body"))
        if body is None:
            raise ValueError("DOCX 没有可识别的正文。")
        return [(None, "\n".join(document_blocks(body, tag)))]
    except (BadZipFile, XML.ParseError, KeyError, RecursionError, RuntimeError, NotImplementedError, OSError):
        raise ValueError("该文件不是有效的 DOCX，或其中的正文无法读取。") from None


def word_clx(stream, table):
    # MS-DOC's FIB places ccpText at long index 3 and the CLX at pair index 33.
    word_count = unpack_from("<H", stream, 32)[0]
    long_count_offset = 34 + word_count * 2
    long_count = unpack_from("<H", stream, long_count_offset)[0]
    pairs_offset = long_count_offset + 2 + long_count * 4
    pair_count = unpack_from("<H", stream, pairs_offset)[0]
    if long_count < 4 or pair_count <= 33:
        raise ValueError("DOC 的文本索引缺失。")
    main_length = unpack_from("<I", stream, long_count_offset + 2 + 3 * 4)[0]
    if main_length > MAX_TEXT_CHARS:
        raise ValueError("DOC 正文超过 20 万字符，请拆分文件。")
    location, length = unpack_from("<II", stream, pairs_offset + 2 + 33 * 8)
    if length < 5 or location + length > len(table):
        raise ValueError("DOC 的文本索引损坏。")
    return main_length, table[location:location + length]


def word_pieces(clx):
    offset = 0
    while offset < len(clx) and clx[offset] == 1:
        property_size = unpack_from("<H", clx, offset + 1)[0]
        offset += 3 + property_size
    if offset >= len(clx) or clx[offset] != 2:
        raise ValueError("DOC 的文本分段索引损坏。")
    size = unpack_from("<I", clx, offset + 1)[0]
    if size < 4 or (size - 4) % 12 or offset + 5 + size > len(clx):
        raise ValueError("DOC 的文本分段索引损坏。")
    return clx[offset + 5:offset + 5 + size], (size - 4) // 12


def word_body(stream, table):
    main_length, clx = word_clx(stream, table)
    if not main_length:
        return ""
    pieces, count = word_pieces(clx)
    if not count or unpack_from("<I", pieces)[0] != 0:
        raise ValueError("DOC 的正文位置无效。")
    descriptor_offset = (count + 1) * 4
    result = bytearray()
    for index in range(count):
        start, stop = unpack_from("<II", pieces, index * 4)
        if start >= main_length:
            break
        if stop <= start:
            raise ValueError("DOC 的正文位置无效。")
        length = min(main_length, stop) - start
        encoded_offset = unpack_from("<I", pieces, descriptor_offset + 8 * index + 2)[0]
        compressed = encoded_offset & 0x40000000
        address = encoded_offset & 0x3FFFFFFF
        if compressed:
            address //= 2
        end = address + (length if compressed else length * 2)
        if end > len(stream):
            raise ValueError("DOC 的正文内容不完整。")
        piece = stream[address:end]
        result.extend(piece.decode("cp1252", errors="replace").encode("utf-16-le") if compressed else piece)
    if len(result) != main_length * 2:
        raise ValueError("DOC 的正文内容不完整。")
    return result.decode("utf-16-le", errors="replace")


def visible_word_text(raw):
    # Word separates instructions and cached results of fields with control codes.
    # The knowledge base should only receive their visible contents.
    fields = []
    hidden = 0
    result = []
    for char in raw:
        if char == "\x13":
            fields.append(True)
            hidden += 1
        elif char == "\x14":
            if fields and fields[-1]:
                fields[-1] = False
                hidden -= 1
        elif char == "\x15":
            if fields:
                hidden -= fields.pop()
        elif not hidden:
            result.append(char)
    text = "".join(result).translate(str.maketrans({"\x07": "\t", "\x0b": "\n", "\x0c": "\n", "\x0e": "\n", "\r": "\n"}))
    return re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", text)


def extract_doc(payload):
    try:
        import olefile
    except ModuleNotFoundError:
        raise ValueError("当前环境缺少旧版 DOC 解析依赖，请安装项目的 requirements.txt。") from None

    if not payload.startswith(OLE_SIGNATURE):
        raise ValueError("该文件不是有效的 Word 97–2003 DOC，请核对文件格式。")
    try:
        with olefile.OleFileIO(BytesIO(payload)) as document:
            with document.openstream("WordDocument") as input_stream:
                stream = input_stream.read()
            identity, version = unpack_from("<HH", stream)
            if identity != 0xA5EC or version < 0xC1:
                raise ValueError("仅支持 Word 97–2003 DOC，更早的 Word 文件请另存为 DOCX。")
            flags = unpack_from("<H", stream, 10)[0]
            if flags & 0x0100:
                raise ValueError("DOC 已加密，请先解密后再导入。")
            with document.openstream("1Table" if flags & 0x0200 else "0Table") as tables:
                table = tables.read()
        return [(None, visible_word_text(word_body(stream, table)))]
    except (OSError, StructError, IndexError, RecursionError):
        raise ValueError("该文件的 Word DOC 结构不完整或已损坏。") from None


EXTRACTORS = {
    ".pdf": extract_pdf,
    ".docx": extract_docx,
    ".doc": extract_doc,
    ".txt": extract_text,
    ".md": extract_text,
    ".markdown": extract_text,
}
DOCUMENT_FORMATS = frozenset(EXTRACTORS)


def extract_document(filename: str, payload: bytes) -> list[Section]:
    parser = EXTRACTORS.get(Path(filename).suffix.lower())
    if parser is None:
        raise ValueError("支持导入 PDF、DOCX、DOC、TXT、MD 和 Markdown 文件。")
    sections = []
    total_length = 0
    for locator, raw in parser(payload):
        body = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
        if body:
            sections.append((locator, body))
            total_length += len(body)
            if total_length > MAX_TEXT_CHARS:
                raise ValueError("提取的文字超过 20 万字符，请拆分文件。")
    if not sections:
        raise ValueError("文件中没有可导入的文字。")
    return sections
