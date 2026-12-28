import csv
import hashlib
import io
import json
import math
import re
import sqlite3
import zlib
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from functools import partial
from pathlib import Path

from document_extract import extract_document


SAMPLE_DIR = Path(__file__).with_name("samples")
CHINA = timezone(timedelta(hours=8))
PAID = "status IN ('已完成', '已退款')"
NET_CENTS = f"CASE WHEN {PAID} THEN amount_cents - refund_cents ELSE 0 END"
COLUMNS = {
    "order_id": ("order_id", "orderId", "订单号", "订单编号"),
    "order_date": ("order_date", "orderDate", "订单日期", "下单日期", "日期"),
    "region": ("region", "区域", "地区", "大区"),
    "channel": ("channel", "渠道", "销售渠道"),
    "product": ("product", "商品", "产品", "产品名称", "商品名称"),
    "quantity": ("quantity", "数量", "商品数量"),
    "amount": ("amount", "订单金额", "订单金额(元)", "订单金额（元）", "成交金额", "金额"),
    "refund": ("refund", "refund_amount", "refundAmount", "退款金额", "退款金额(元)", "退款金额（元）"),
    "status": ("status", "状态", "订单状态"),
}
STATUSES = {
    "已完成": "已完成", "完成": "已完成", "已支付": "已完成", "completed": "已完成", "paid": "已完成",
    "已退款": "已退款", "退款": "已退款", "部分退款": "已退款", "refunded": "已退款",
    "已取消": "已取消", "取消": "已取消", "cancelled": "已取消", "canceled": "已取消",
    "待付款": "待付款", "未支付": "待付款", "pending": "待付款", "unpaid": "待付款",
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS orders (
    order_id TEXT PRIMARY KEY,
    order_date TEXT NOT NULL,
    region TEXT NOT NULL,
    channel TEXT NOT NULL,
    product TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    refund_cents INTEGER NOT NULL,
    status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_by_date ON orders(order_date);
CREATE TABLE IF NOT EXISTS imports (
    id INTEGER PRIMARY KEY,
    report TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS order_import_trace (
    import_id INTEGER NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
    row_number INTEGER NOT NULL,
    payload BLOB NOT NULL,
    PRIMARY KEY (import_id, row_number)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    source TEXT NOT NULL,
    content TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS document_chunks (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    excerpt TEXT NOT NULL,
    locator TEXT,
    PRIMARY KEY (document_id, position)
);
"""
UPSERT_ORDER = """
INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(order_id) DO UPDATE SET
    order_date=excluded.order_date, region=excluded.region, channel=excluded.channel,
    product=excluded.product, quantity=excluded.quantity, amount_cents=excluded.amount_cents,
    refund_cents=excluded.refund_cents, status=excluded.status
"""


def _now():
    return datetime.now(CHINA).isoformat(timespec="seconds")


def _decode(payload):
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            result = payload.decode(encoding)
            if "\x00" not in result:
                return result
        except UnicodeDecodeError:
            continue
    raise ValueError("无法读取文件，请使用 UTF-8 或 GB18030 文本编码。")


def _filename(filename):
    if not isinstance(filename, str):
        raise ValueError("缺少文件名。")
    name = re.split(r"[/\\]", filename)[-1].strip()
    if not name or len(name) > 150 or any(ord(char) < 32 for char in name):
        raise ValueError("文件名为空、过长或含有控制字符。")
    return name


def _field(record, name):
    for alias in COLUMNS[name]:
        if alias in record:
            return alias, record[alias]
    return None, None


def _required_text(value, *, label):
    if value is None or isinstance(value, (dict, list, bool)):
        raise ValueError(f"{label}缺失或格式不正确")
    value = str(value).strip()
    if not value or len(value) > 80 or any(ord(char) < 32 for char in value):
        raise ValueError(f"{label}缺失或格式不正确")
    return value


def _order_date(value):
    value = str(value or "").strip()
    match = re.fullmatch(r"(\d{4})([-/])(\d{1,2})\2(\d{1,2})", value)
    if match:
        year, _, month, day = match.groups()
        try:
            return date(int(year), int(month), int(day)).isoformat()
        except ValueError:
            pass
    raise ValueError("订单日期无效，请使用 YYYY-MM-DD 或 YYYY/MM/DD")


def _cents(value, label, optional=False):
    if optional and (value is None or str(value).strip() == ""):
        return 0
    value = str(value).strip().removeprefix("¥").removeprefix("￥").strip()
    if not re.fullmatch(r"(?:[0-9]{1,10}|[0-9]{1,3}(?:,[0-9]{3}){1,3})(?:\.[0-9]{1,2})?", value):
        raise ValueError(f"{label}必须是非负金额，最多保留两位小数")
    result = int(Decimal(value.replace(",", "")) * 100)
    if result > 100_000_000_000:
        raise ValueError(f"{label}超过单笔订单金额上限")
    return result


def _quantity(value):
    value = str(value).strip()
    if not re.fullmatch(r"[0-9]{1,7}", value) or not 1 <= int(value) <= 1_000_000:
        raise ValueError("数量必须是 1 到 100 万之间的整数")
    return int(value)


def _status(value):
    status = STATUSES.get(str(value).strip().lower())
    if status is None:
        raise ValueError("订单状态无效，请使用已完成、已退款、已取消或待付款")
    return status


ORDER_FIELDS = (
    ("order_id", "订单号", "order_id", "去除首尾空白并检查必填。", partial(_required_text, label="订单号")),
    ("order_date", "订单日期", "order_date", "校验日期并统一为 YYYY-MM-DD。", _order_date),
    ("region", "区域", "region", "去除首尾空白并检查必填。", partial(_required_text, label="区域")),
    ("channel", "渠道", "channel", "去除首尾空白并检查必填。", partial(_required_text, label="渠道")),
    ("product", "商品", "product", "去除首尾空白并检查必填。", partial(_required_text, label="商品")),
    ("quantity", "数量", "quantity", "转为 1 至 100 万之间的整数。", _quantity),
    ("amount", "订单金额", "amount", "以元校验金额格式和范围，保留原值。", partial(_cents, label="订单金额")),
    ("refund", "退款金额", "refund_cents", "空值按 0 元处理，将元转换为整数分并核对退款约束。",
     partial(_cents, label="退款金额", optional=True)),
    ("status", "订单状态", "status", "将中英文状态映射到统一的业务状态。", _status),
)


class _InvalidOrder(ValueError):
    def __init__(self, message, field=None):
        super().__init__(message)
        self.field = field


def _normalize(record, raw_fields):
    if not isinstance(record, dict) or None in record:
        raise _InvalidOrder("订单行格式不正确，请核对列数")
    cleaned_values = []
    storage_values = []
    for (key, _, _, _, normalize), (_, raw_value) in zip(ORDER_FIELDS, raw_fields):
        try:
            storage_value = normalize(raw_value)
        except ValueError as exc:
            raise _InvalidOrder(str(exc), key) from exc
        storage_values.append(storage_value)
        cleaned_values.append(raw_value if key == "amount" else storage_value)
    amount_cents, refund_cents, status = storage_values[-3:]
    if refund_cents > amount_cents or (refund_cents and status in {"已取消", "待付款"}):
        raise _InvalidOrder("退款金额超过订单金额，或未支付订单存在退款", "refund")
    return tuple(cleaned_values), tuple(storage_values)


def _value_changed(before, after):
    return type(before) is not type(after) or before != after


def _trace_value(value):
    if type(value) is int and value.bit_length() > 53:
        value = str(value) if value.bit_length() <= 400 else "…"
    if isinstance(value, str):
        prefix = value if len(value) <= 120 else value[:119] + "…"
        return prefix.encode("utf-8", errors="replace").decode("utf-8")
    if type(value) in (int, bool) or (type(value) is float and math.isfinite(value)):
        return value
    return None


def _trace_fields(raw_fields, cleaned, invalid_field, source_columns):
    fields = []
    for index, ((key, label, target, rule, _), (source, before)) in enumerate(zip(ORDER_FIELDS, raw_fields)):
        after = cleaned[index] if cleaned is not None else None
        field = {"label": label, "source": _trace_value(source_columns.get(source, source)), "target": target,
                 "before": _trace_value(before), "after": _trace_value(after),
                 "changed": cleaned is not None and _value_changed(before, after), "rule": rule}
        if key == invalid_field:
            field["invalid"] = True
        fields.append(field)
    return fields


def _save_trace_row(db, import_id, row, outcome, reason, raw_fields, source_columns, *,
                    cleaned=None, invalid_field=None, duplicate_type=None):
    evidence = {"row": row, "outcome": outcome, "reason": reason,
                "fields": _trace_fields(raw_fields, cleaned, invalid_field, source_columns)}
    if duplicate_type:
        evidence["duplicate_type"] = duplicate_type
    payload = json.dumps(evidence, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    db.execute("INSERT INTO order_import_trace(import_id, row_number, payload) VALUES (?, ?, ?)",
               (import_id, row, zlib.compress(payload, level=3)))


def _trace_page(db, import_id, offset, limit):
    report = db.execute("SELECT report FROM imports WHERE id = ?", (import_id,)).fetchone()
    if report is None:
        return None
    trace = json.loads(report[0]).get("trace")
    if not isinstance(trace, dict) or trace.get("import_id") != import_id:
        return None
    total = trace["total_rows"]
    rows = []
    if offset < total:
        # Row numbers are consecutive and one-based, so the primary key can seek to the next page.
        payloads = db.execute("""
            SELECT payload FROM order_import_trace WHERE import_id = ? AND row_number > ?
            ORDER BY row_number LIMIT ?
        """, (import_id, offset, limit))
        rows = [json.loads(zlib.decompress(row[0])) for row in payloads]
    return {"rows": rows, "total": total, "offset": offset, "limit": limit}


def _ingest_orders(db, source, records, source_columns):
    counts = {"normalized": 0, "inserted": 0, "updated": 0, "batch_duplicates": 0, "existing_duplicates": 0}
    rejected = 0
    errors = []
    seen = set()
    db.execute("BEGIN IMMEDIATE")
    import_id = db.execute("INSERT INTO imports(report) VALUES ('{}')").lastrowid
    for row, record in enumerate(records, 1):
        raw_fields = [_field(record, key) if isinstance(record, dict) else (None, None)
                      for key, *_ in ORDER_FIELDS]
        try:
            cleaned, order = _normalize(record, raw_fields)
        except _InvalidOrder as exc:
            rejected += 1
            if len(errors) < 12:
                errors.append(f"第 {row} 条：{exc}")
            _save_trace_row(db, import_id, row, "rejected", str(exc), raw_fields, source_columns,
                            invalid_field=exc.field)
            continue
        if any(_value_changed(before, after) for (_, before), after in zip(raw_fields, cleaned)):
            counts["normalized"] += 1
        order_id = order[0]
        if order_id in seen:
            counts["batch_duplicates"] += 1
            _save_trace_row(db, import_id, row, "duplicate", "订单号在本批已出现，保留首条通过校验的记录。",
                            raw_fields, source_columns, cleaned=cleaned, duplicate_type="batch")
            continue
        seen.add(order_id)
        previous = db.execute("SELECT * FROM orders WHERE order_id = ?", (order_id,)).fetchone()
        if previous is not None and tuple(previous) == order:
            counts["existing_duplicates"] += 1
            _save_trace_row(db, import_id, row, "duplicate", "与库中同订单号记录一致，跳过写入。",
                            raw_fields, source_columns, cleaned=cleaned, duplicate_type="existing")
            continue
        db.execute(UPSERT_ORDER, order)
        if previous is None:
            outcome, reason = "inserted", "清洗通过，新增订单。"
        else:
            outcome, reason = "updated", "清洗通过，按订单号更新已入库记录。"
        counts[outcome] += 1
        _save_trace_row(db, import_id, row, outcome, reason, raw_fields, source_columns, cleaned=cleaned)
    total = len(records)
    report = {"source": source, "received": total, "accepted": counts["inserted"] + counts["updated"],
              "rejected": rejected, "duplicates": counts["batch_duplicates"] + counts["existing_duplicates"],
              "imported_at": _now(), "errors": errors,
              "trace": {"counts": counts, "import_id": import_id, "total_rows": total}}
    db.execute("UPDATE imports SET report = ? WHERE id = ?", (json.dumps(report, ensure_ascii=False), import_id))
    return report


def sample_rows():
    """模拟零售系统的原始订单接口，保留系统字段和故意加入的脏数据。"""
    regions = ("华东", "华南", "华北", "西南")
    channels = ("线上商城", "直营网点", "经销渠道")
    products = (("智能网关", 1280), ("边缘终端", 1960), ("门禁控制器", 690), ("环境传感器", 360))
    rows = []
    for month, size in ((9, 28), (10, 34), (11, 46)):
        for index in range(size):
            region = regions[(index % 9 + index // 7) % len(regions)]
            channel = channels[(index + index // 4 + month) % len(channels)]
            product, price = products[(index * 3 + index // 5 + month) % len(products)]
            quantity = 1 + (index + month + index // 4) % 5
            day = 1 + index * 27 // size
            amount = quantity * price - (50 if index % 6 == 0 else 0)
            status = "completed"
            refund = 0
            if index % 13 == 4:
                status = "refunded"
                refund = amount if index % 2 == 0 else price
            elif index % 17 == 8:
                status = "cancelled"
            elif index % 19 == 12:
                status = "pending"
            rows.append({
                "orderId": f"DEMO-2026{month:02d}-{index + 1:03d}",
                "orderDate": f"2026/{month}/{day}" if index % 7 == 0 else f"2026-{month:02d}-{day:02d}",
                "region": f" {region} " if index % 5 == 0 else region,
                "channel": channel,
                "product": product,
                "quantity": str(quantity),
                "amount": f"{amount:,.2f}",
                "refundAmount": f"{refund}.00" if refund else "",
                "status": status,
            })
    rows.extend([
        dict(rows[6]),
        {**rows[0], "orderId": "BAD-001", "orderDate": "2026-11-31"},
        {**rows[1], "orderId": "BAD-002", "amount": "未知"},
        {**rows[2], "orderId": "", "region": ""},
    ])
    return rows


def cleaning_preview():
    """Run the sample feed through the normal import without touching the application's database."""
    with closing(sqlite3.connect(":memory:")) as db, db:
        db.executescript(SCHEMA)
        report = _ingest_orders(db, "模拟业务系统", sample_rows(), {})
        trace = report["trace"]
        page = _trace_page(db, trace["import_id"], 0, trace["total_rows"])
        trace["examples"] = page["rows"]
        del trace["import_id"]
        return report


def _chunks(content):
    for block in re.split(r"\n\s*\n", content.strip()):
        block = block.strip()
        if block:
            for start in range(0, len(block), 540):
                yield block[start:start + 600]


def _keywords(value):
    words = re.findall(r"[a-z0-9_]+|[\u3400-\u9fff]+", value.lower())
    terms = set()
    for word in words:
        if word.isascii():
            terms.add(word)
        else:
            for length in (2, 3, 4):
                terms.update(word[index:index + length] for index in range(len(word) - length + 1))
    return terms - {"请问", "一下", "什么", "怎么", "多少", "如何", "哪些", "能否", "可以", "数据", "业务", "说明"}


class Store:
    def __init__(self, db_path):
        self.db_path = Path(db_path).resolve()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db, db:
            db.execute("PRAGMA journal_mode=WAL").fetchone()
            db.executescript(SCHEMA)
            db.execute("BEGIN IMMEDIATE")
            if not any(column["name"] == "locator" for column in db.execute("PRAGMA table_info(document_chunks)")):
                db.execute("ALTER TABLE document_chunks ADD COLUMN locator TEXT")
            for sample in ("销售指标口径.md", "订单状态与退款规则.md", "渠道与区域分类.md"):
                path = SAMPLE_DIR / sample
                self._save_document(db, f"sample-{path.stem}", f"演示知识库 · {sample}", path.stem,
                                    path.read_text(encoding="utf-8"), replace=False)

    def connect(self):
        db = sqlite3.connect(self.db_path, timeout=8)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def ingest_orders(self, source, records, *, source_columns=None):
        with closing(self.connect()) as db, db:
            return _ingest_orders(db, source, records, source_columns or {})

    def trace_rows(self, import_id, offset, limit):
        if type(import_id) is not int or not 1 <= import_id <= 2**63 - 1:
            return None
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 2**63 - 1:
            raise ValueError("清洗记录分页参数无效。")
        with closing(self.connect()) as db, db:
            db.execute("BEGIN")
            return _trace_page(db, import_id, offset, limit)

    def import_csv(self, filename, payload):
        filename = _filename(filename)
        if not filename.lower().endswith(".csv"):
            raise ValueError("请上传 CSV 订单文件。")
        reader = csv.DictReader(io.StringIO(_decode(payload), newline=""), strict=True)
        try:
            raw_headers = reader.fieldnames or []
            reader.fieldnames = [name.strip() for name in raw_headers]
            source_columns = dict(zip(reader.fieldnames, raw_headers))
            if len(reader.fieldnames) != len(set(reader.fieldnames)):
                raise ValueError("订单 CSV 包含重复列名。")
            missing = []
            for name, aliases in COLUMNS.items():
                present = [alias for alias in aliases if alias in reader.fieldnames]
                if len(present) > 1:
                    raise ValueError(f"订单 CSV 包含重复字段：{aliases[-1]}。")
                if not present and name != "refund":
                    missing.append(aliases[-1])
            if missing:
                raise ValueError("订单 CSV 缺少必填列：" + "、".join(missing) + "。")
            records = list(reader)
        except csv.Error as exc:
            raise ValueError("订单 CSV 格式无效，请检查引号和分隔符。") from exc
        if not records:
            raise ValueError("订单 CSV 没有数据行。")
        return self.ingest_orders(f"CSV · {filename}", records, source_columns=source_columns)

    def status(self):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN")
            result = dict(db.execute(f"""
                SELECT COUNT(*) AS orders, COALESCE(SUM({NET_CENTS}), 0) / 100.0 AS revenue,
                       COUNT(CASE WHEN status = '已完成' THEN 1 END) AS completed,
                       COUNT(DISTINCT region) AS regions
                FROM orders
            """).fetchone())
            result["monthly"] = [dict(row) for row in db.execute(f"""
                SELECT substr(order_date, 1, 7) AS month, SUM({NET_CENTS}) / 100.0 AS revenue
                FROM orders GROUP BY month ORDER BY month DESC LIMIT 12
            """)][::-1]
            result["recent"] = [dict(row) for row in db.execute("""
                SELECT order_id, order_date, region, channel, product, amount_cents / 100.0 AS amount, status
                FROM orders ORDER BY order_date DESC, order_id DESC LIMIT 8
            """)]
            last_import = db.execute("SELECT report FROM imports ORDER BY id DESC LIMIT 1").fetchone()
            result["last_import"] = json.loads(last_import[0]) if last_import else None
        return result

    def catalog(self):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN")
            result = dict(db.execute("""
                SELECT COUNT(*) AS count, MIN(order_date) AS date_min, MAX(order_date) AS date_max FROM orders
            """).fetchone())
            for column, key in (("region", "regions"), ("channel", "channels"),
                                ("product", "products"), ("status", "statuses")):
                result[key] = [row[0] for row in db.execute(f"""
                    SELECT DISTINCT {column} FROM orders ORDER BY {column} LIMIT 16
                """)]
        return result

    def _save_document(self, db, document_id, source, title, content, replace=True, sections=None):
        existing = db.execute("SELECT content FROM documents WHERE id = ?", (document_id,)).fetchone()
        if existing is None or (replace and existing[0] != content):
            db.execute("""
                INSERT INTO documents(id,title,source,content,updated_at) VALUES (?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET title=excluded.title, source=excluded.source,
                    content=excluded.content, updated_at=excluded.updated_at
            """, (document_id, title, source, content, _now()))
            db.execute("DELETE FROM document_chunks WHERE document_id = ?", (document_id,))
            chunks = ((excerpt, locator) for locator, text in (sections or [(None, content)]) for excerpt in _chunks(text))
            db.executemany("INSERT INTO document_chunks (document_id, position, excerpt, locator) VALUES (?, ?, ?, ?)",
                           ((document_id, index, excerpt, locator) for index, (excerpt, locator) in enumerate(chunks)))
        return dict(db.execute("SELECT id,title,source,updated_at FROM documents WHERE id = ?", (document_id,)).fetchone())

    def add_document(self, filename, payload):
        filename = _filename(filename)
        path = Path(filename)
        sections = extract_document(filename, payload)
        content = "\n\n".join(f"【{locator}】\n{text}" if locator else text for locator, text in sections)
        if re.search(r"\bsk-[0-9a-zA-Z_-]{16,}", content):
            raise ValueError("文件中疑似包含 API Key，请移除密钥后再导入知识库。")
        heading = re.match(r"#{1,3}[ \t]+([^\n]+)", content)
        title = heading[1].strip()[:100] if heading else path.stem
        document_id = "doc-" + hashlib.sha256(filename.encode("utf-8")).hexdigest()[:20]
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            return self._save_document(db, document_id, filename, title, content, sections=sections)

    def documents(self):
        with closing(self.connect()) as db:
            return [dict(row) for row in db.execute("""
                SELECT id,title,source,updated_at FROM documents ORDER BY updated_at DESC, title
            """)]

    def document(self, document_id):
        with closing(self.connect()) as db:
            row = db.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
            return dict(row) if row else None

    def search(self, question):
        terms = _keywords(question)
        with closing(self.connect()) as db:
            candidates = db.execute("""
                SELECT d.id, d.title, d.source, c.excerpt, c.locator FROM documents d
                JOIN document_chunks c ON c.document_id = d.id ORDER BY d.title,c.position
            """).fetchall()
        scored = []
        for row in candidates:
            in_excerpt = terms & _keywords(row["excerpt"])
            in_title = terms & _keywords(row["title"])
            score = sum(len(term) - 1 for term in in_excerpt) + sum(len(term) - 1 for term in in_title)
            if score:
                scored.append((score, row))
        matches = []
        seen = set()
        document_matches = {}
        for score, row in sorted(scored, key=lambda item: item[0], reverse=True):
            key = (row["id"], row["locator"])
            if score < 2 or key in seen or document_matches.get(row["id"], 0) >= 2:
                continue
            seen.add(key)
            document_matches[row["id"]] = document_matches.get(row["id"], 0) + 1
            source = {field: row[field] for field in ("title", "source", "excerpt")}
            if row["locator"]:
                source["locator"] = row["locator"]
            matches.append(source)
            if len(matches) == 4:
                break
        return matches
