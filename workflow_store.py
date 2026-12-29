import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path


CHINA = timezone(timedelta(hours=8))
DATASET_NAMES = {
    "orders": "清洗后订单数据",
    "pretrain": "预训练文本语料",
    "sft": "监督微调问答集",
    "rag": "知识检索文本集",
    "image_labels": "人工复核图片标签集",
}
PREVIEW_SIZE = 3
SCHEMA = """
CREATE TABLE IF NOT EXISTS workflow_datasets (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    record_count INTEGER NOT NULL,
    preview TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (kind, version)
);
CREATE TABLE IF NOT EXISTS workflow_dataset_rows (
    dataset_id INTEGER NOT NULL REFERENCES workflow_datasets(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (dataset_id, position)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS workflow_handoffs (
    id INTEGER PRIMARY KEY,
    dataset_id INTEGER NOT NULL REFERENCES workflow_datasets(id),
    operation TEXT NOT NULL CHECK (operation IN ('delivery', 'training')),
    created_at TEXT NOT NULL
);
"""
# Keep archived datasets and their handoffs intact in existing workspaces.
ACTIVE_DATASETS = "(SELECT * FROM workflow_datasets WHERE kind <> 'evaluation')"
DATASETS = f"SELECT id, kind, name, version, record_count AS count, preview, created_at FROM {ACTIVE_DATASETS}"
HANDOFFS = f"""
SELECT h.id, h.dataset_id, h.operation, h.created_at, d.name AS dataset_name, d.kind,
       d.version, d.record_count AS count
FROM workflow_handoffs h JOIN {ACTIVE_DATASETS} d ON d.id = h.dataset_id
"""


def _now():
    return datetime.now(CHINA).isoformat(timespec="seconds")


def _json(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _download_url(dataset_id):
    return f"/api/workflow/datasets/{dataset_id}/download"


def _dataset_public(row):
    if row is None:
        return None
    result = dict(row)
    result["preview"] = json.loads(result["preview"])
    result["download_url"] = _download_url(result["id"])
    return result


def _handoff_public(row):
    result = {key: row[key] for key in ("id", "dataset_id", "dataset_name", "version", "count", "created_at")}
    result["download_url"] = _download_url(row["dataset_id"])
    if row["operation"] == "training":
        result["status"] = "prepared"
        result["manifest_url"] = f"/api/workflow/training/{row['id']}/manifest"
        result["manifest"] = {
            "schema": "dataai-sft-manifest-v1",
            "task": "sft",
            "status": "prepared",
            "created_at": row["created_at"],
            "dataset": {"id": row["dataset_id"], "name": row["dataset_name"], "version": row["version"],
                        "count": row["count"], "format": "jsonl-messages", "download_url": result["download_url"]},
        }
    return result


def _tables(db):
    return {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type = 'table'")}


def _source_counts(db):
    tables = _tables(db)
    counts = {table: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] if table in tables else 0
              for table in ("orders", "documents", "images")}
    counts["reviewed_images"] = 0
    if "images" in tables and _has_column(db, "images", "review_status"):
        counts["reviewed_images"] = db.execute("SELECT COUNT(*) FROM images WHERE review_status = 'reviewed'").fetchone()[0]
    return counts


def _has_column(db, table, column):
    return any(row["name"] == column for row in db.execute(f"PRAGMA table_info({table})"))


def _order_records(db, tables):
    if "orders" not in tables:
        return
    rows = db.execute("""
        SELECT order_id, order_date, region, channel, product, quantity, amount_cents, refund_cents, status
        FROM orders ORDER BY order_date, order_id
    """)
    for row in rows:
        order = dict(row)
        order["amount"] = format(Decimal(order.pop("amount_cents")).scaleb(-2), ".2f")
        yield order


def _text_records(db, tables, kind):
    if not {"documents", "document_chunks"} <= tables:
        return
    locator = "c.locator" if _has_column(db, "document_chunks", "locator") else "NULL"
    rows = db.execute(f"""
        SELECT d.id AS document_id, d.title, d.source, d.updated_at, c.position, c.excerpt, {locator} AS locator
        FROM documents d JOIN document_chunks c ON c.document_id = d.id
        ORDER BY d.id, c.position
    """)
    for row in rows:
        metadata = {key: row[key] for key in ("document_id", "title", "source", "updated_at", "locator")}
        metadata["chunk"] = row["position"] + 1
        record = {"text": row["excerpt"], "metadata": metadata}
        if kind == "rag":
            record["id"] = f"{row['document_id']}:{metadata['chunk']}"
        yield record


def _image_label_records(db, tables):
    if "images" not in tables or not _has_column(db, "images", "review_status"):
        return
    rows = db.execute("SELECT id, filename, tags, reviewed_at FROM images WHERE review_status = 'reviewed' ORDER BY id")
    for row in rows:
        sources = []
        if "image_business_sources" in tables:
            sources = [dict(item) for item in db.execute("""
                SELECT source_system, external_id FROM image_business_sources WHERE image_id = ?
                ORDER BY source_system, external_id
            """, (row["id"],))]
        yield {"image_id": row["id"], "filename": row["filename"], "image_ref": f"/api/images/{row['id']}/preview",
               "tags": json.loads(row["tags"]), "reviewed_at": row["reviewed_at"], "business_sources": sources}


def _sft_examples():
    """Return training examples in chat-message JSONL format, one object per line."""
    system = "你是 DataAI 的订单知识助手。请按销售指标口径和订单规则用中文简洁回答。"
    examples = (
        ("一笔已退款订单金额 1,250 元，实际退回 350 元。这笔订单还计多少净销售额？",
         "计 900 元净销售额。部分退款后按订单金额减实际退款金额计算。"),
        ("已完成、已退款、已取消和待付款各有 1 笔，订单总量与已完成订单数分别是多少？",
         "订单总量为 4 笔，包含所有状态。已完成订单数为 1 笔，只统计状态为已完成的订单。"),
        ("做各区域的销售榜时，应该按什么金额和顺序排？",
         "先按区域汇总净销售额，再按净销售额从高到低排列。"),
        ("上期净销售额为 0 元，本期为 300 元，怎么展示环比增长率？",
         "应展示为无法计算。环比增长率以上期净销售额为分母，上期为零时没有可计算值。"),
        ("直营网点和经销渠道可以合成一个渠道统计吗？",
         "按订单记录的渠道归属统计，直营网点和经销渠道分别列示。"),
    )
    return [{"messages": [
        {"role": "system", "content": system},
        {"role": "user", "content": question},
        {"role": "assistant", "content": answer},
    ]} for question, answer in examples]


def _records_for(db, kind):
    if kind == "sft":
        return _sft_examples()
    tables = _tables(db)
    if kind == "orders":
        return _order_records(db, tables)
    if kind == "image_labels":
        return _image_label_records(db, tables)
    return _text_records(db, tables, kind)


class WorkflowStore:
    def __init__(self, db_path):
        self.db_path = Path(db_path).resolve()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db, db:
            db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA + "\nCOMMIT;")

    def _connect(self):
        db = sqlite3.connect(self.db_path, timeout=8)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def overview(self):
        with closing(self._connect()) as db, db:
            db.execute("BEGIN")
            handoffs = db.execute(HANDOFFS + " ORDER BY h.id DESC").fetchall()
            return {
                "sources": _source_counts(db),
                "datasets": [_dataset_public(row) for row in db.execute(DATASETS + " ORDER BY id DESC")],
                "deliveries": [_handoff_public(row) for row in handoffs if row["operation"] == "delivery"],
                "training": [_handoff_public(row) for row in handoffs if row["operation"] == "training"],
            }

    def create_dataset(self, kind):
        if not isinstance(kind, str) or kind not in DATASET_NAMES:
            raise ValueError("请选择受支持的数据集类型。")
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            version = db.execute("SELECT COALESCE(MAX(version), 0) + 1 FROM workflow_datasets WHERE kind = ?",
                                 (kind,)).fetchone()[0]
            dataset_id = db.execute("""
                INSERT INTO workflow_datasets(kind, name, version, record_count, preview, created_at)
                VALUES (?, ?, ?, 0, '[]', ?)
            """, (kind, DATASET_NAMES[kind], version, _now())).lastrowid
            preview = []
            count = 0
            for count, record in enumerate(_records_for(db, kind), 1):
                db.execute("INSERT INTO workflow_dataset_rows(dataset_id, position, record) VALUES (?, ?, ?)",
                           (dataset_id, count, _json(record)))
                if count <= PREVIEW_SIZE:
                    preview.append(record)
            if count == 0:
                if kind == "image_labels":
                    raise ValueError("暂无已完成复核的图片，请先在图片标签页确认标签。")
                raise ValueError("当前没有可生成的数据，请先准备并导入相应的业务资料。")
            db.execute("UPDATE workflow_datasets SET record_count = ?, preview = ? WHERE id = ?",
                       (count, _json(preview), dataset_id))
            return _dataset_public(db.execute(DATASETS + " WHERE id = ?", (dataset_id,)).fetchone())

    def dataset(self, dataset_id):
        with closing(self._connect()) as db:
            return _dataset_public(db.execute(DATASETS + " WHERE id = ?", (dataset_id,)).fetchone())

    def dataset_records(self, dataset_id):
        with closing(self._connect()) as db, db:
            db.execute("BEGIN")
            if db.execute(f"SELECT id FROM {ACTIVE_DATASETS} WHERE id = ?", (dataset_id,)).fetchone() is None:
                return None
            rows = db.execute("SELECT record FROM workflow_dataset_rows WHERE dataset_id = ? ORDER BY position", (dataset_id,))
            return [json.loads(row[0]) for row in rows]

    def _record_handoff(self, dataset_id, operation):
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            dataset = db.execute(f"SELECT kind FROM {ACTIVE_DATASETS} WHERE id = ?", (dataset_id,)).fetchone()
            if dataset is None:
                return None
            if operation == "training" and dataset["kind"] != "sft":
                raise ValueError("请选择监督微调问答集，才能准备 SFT 训练清单。")
            handoff_id = db.execute("INSERT INTO workflow_handoffs(dataset_id, operation, created_at) VALUES (?, ?, ?)",
                                    (dataset_id, operation, _now())).lastrowid
            return _handoff_public(db.execute(HANDOFFS + " WHERE h.id = ?", (handoff_id,)).fetchone())

    def record_delivery(self, dataset_id):
        return self._record_handoff(dataset_id, "delivery")

    def prepare_training(self, dataset_id):
        return self._record_handoff(dataset_id, "training")

    def training(self, training_id):
        with closing(self._connect()) as db:
            row = db.execute(HANDOFFS + " WHERE h.id = ? AND h.operation = 'training'", (training_id,)).fetchone()
            return _handoff_public(row) if row else None
