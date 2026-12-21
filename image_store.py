import hashlib
import io
import json
import sqlite3
import unicodedata
from collections import defaultdict
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

FORMATS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".webp": "WEBP"}
IMAGE_EXTENSIONS = frozenset(FORMATS)
MAX_FILE_SIZE = 10 * 1024 * 1024
MAX_PIXELS = 20_000_000
MAX_SIDE = 12_000
MAX_TAGS = 20
MAX_TAG_LENGTH = 40
CHINA = timezone(timedelta(hours=8))
REVIEW_COLUMNS = {
    "suggested_tags": "TEXT NOT NULL DEFAULT '[]'",
    "review_status": "TEXT NOT NULL DEFAULT 'none' CHECK(review_status IN ('none', 'pending', 'reviewed'))",
    "suggested_model": "TEXT",
    "suggested_at": "TEXT",
    "reviewed_at": "TEXT",
}
METADATA = ", ".join(("id", "filename", "width", "height", "tags", "revision", "created_at", "updated_at", *REVIEW_COLUMNS))


class TagConflict(RuntimeError):
    def __init__(self, current):
        super().__init__("标签已被其他操作更新，请重新载入后再保存。")
        self.current = current


class BusinessImageConflict(RuntimeError):
    def __init__(self, current):
        super().__init__("来源系统中的此图片编号已绑定另一张图片。请检查编号后再导入。")
        self.current = current


def _timestamp():
    return datetime.now(CHINA).isoformat(timespec="milliseconds")


def _public(row, business_sources):
    result = dict(row)
    result["tags"] = json.loads(result["tags"])
    result["suggested_tags"] = json.loads(result["suggested_tags"])
    result["business_sources"] = business_sources
    business_tags = {}
    for source in business_sources:
        for tag in source["tags"]:
            business_tags.setdefault(tag.casefold(), tag)
    result["business_tags"] = list(business_tags.values())
    result["preview_url"] = f"/api/images/{result['id']}/preview"
    return result


def _has_control_characters(text):
    return any(unicodedata.category(char) in {"Cc", "Cs"} for char in text)


def _filename(filename):
    if not isinstance(filename, str):
        raise ValueError("缺少图片文件名。")
    name = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()
    if not name or len(name) > 150 or _has_control_characters(name):
        raise ValueError("图片文件名无效。")
    return name


def _clean_tags(tags):
    if not isinstance(tags, list) or any(not isinstance(tag, str) for tag in tags):
        raise ValueError("请提供文字标签列表。")
    cleaned = []
    seen = set()
    for tag in tags:
        tag = unicodedata.normalize("NFC", tag.strip())
        key = tag.casefold()
        if not key or key in seen:
            continue
        if len(tag) > MAX_TAG_LENGTH or _has_control_characters(tag):
            raise ValueError(f"每个标签最多 {MAX_TAG_LENGTH} 个字符，且不能含有控制字符。")
        cleaned.append(tag)
        if len(cleaned) > MAX_TAGS:
            raise ValueError(f"每张图片最多可添加 {MAX_TAGS} 个标签。")
        seen.add(key)
    return cleaned


def _safe_text(value, label, max_length):
    if not isinstance(value, str):
        raise ValueError(f"请提供{label}。")
    value = unicodedata.normalize("NFC", value.strip())
    if not value or len(value) > max_length or _has_control_characters(value):
        raise ValueError(f"{label}不能为空，最多 {max_length} 个字符，且不能含有控制字符。")
    return value


def _make_preview(payload, file_format):
    try:
        from PIL import Image, ImageOps
    except ModuleNotFoundError:
        raise ValueError("当前环境缺少图片处理依赖，请安装项目的 requirements.txt。") from None

    try:
        with io.BytesIO(payload) as stream:
            with Image.open(stream, formats=[file_format]) as image:
                width, height = image.size
                if max(width, height) > MAX_SIDE or width * height > MAX_PIXELS:
                    raise ValueError("图片最长边不能超过 12000 像素，总像素不能超过 2000 万。")
                if getattr(image, "n_frames", 1) != 1:
                    raise ValueError("请上传单帧静态图片。")
                image.verify()

            with Image.open(stream, formats=[file_format]) as image:
                ImageOps.exif_transpose(image, in_place=True)
                width, height = image.size
                has_alpha = "A" in image.getbands() or "transparency" in image.info
                mode = "RGBA" if has_alpha else "RGB"
                with image.convert(mode) as converted:
                    converted.thumbnail((800, 600), Image.Resampling.LANCZOS)
                    # Copy pixels onto a fresh canvas so source metadata is never encoded in previews.
                    with Image.new(mode, converted.size) as clean, io.BytesIO() as output:
                        clean.paste(converted)
                        clean.save(output, format="WEBP", quality=86, method=4)
                        return width, height, output.getvalue()
    except Image.DecompressionBombError as exc:
        raise ValueError("图片最长边不能超过 12000 像素，总像素不能超过 2000 万。") from exc
    except (OSError, SyntaxError, EOFError, OverflowError) as exc:
        raise ValueError("文件内容与扩展名不匹配，或图片已损坏。") from exc


def _prepare_image(filename, payload):
    filename = _filename(filename)
    file_format = FORMATS.get(Path(filename).suffix.lower())
    if file_format is None:
        raise ValueError("请上传 PNG、JPEG 或 WebP 图片。")
    if not isinstance(payload, bytes) or not payload or len(payload) > MAX_FILE_SIZE:
        raise ValueError("图片不能为空，且每张最多 10 MiB。")
    width, height, preview = _make_preview(payload, file_format)
    image_id = hashlib.sha256(payload).hexdigest()
    return image_id, filename, width, height, payload, preview


class ImageStore:
    def __init__(self, db_path):
        self.db_path = Path(db_path).resolve()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""
                CREATE TABLE IF NOT EXISTS images (
                    id TEXT PRIMARY KEY,
                    filename TEXT NOT NULL,
                    width INTEGER NOT NULL,
                    height INTEGER NOT NULL,
                    tags TEXT NOT NULL DEFAULT '[]',
                    revision INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    original BLOB NOT NULL,
                    preview BLOB NOT NULL
                )
            """)
            existing_columns = {row["name"] for row in db.execute("PRAGMA table_info(images)")}
            for name, definition in REVIEW_COLUMNS.items():
                if name not in existing_columns:
                    db.execute(f"ALTER TABLE images ADD COLUMN {name} {definition}")
            db.execute("""
                CREATE TABLE IF NOT EXISTS image_business_sources (
                    source_system TEXT NOT NULL,
                    external_id TEXT NOT NULL,
                    image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
                    tags TEXT NOT NULL,
                    PRIMARY KEY (source_system, external_id)
                )
            """)
            db.execute("CREATE INDEX IF NOT EXISTS image_business_sources_by_image ON image_business_sources(image_id)")

    def _connect(self):
        db = sqlite3.connect(self.db_path, timeout=8)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def _business_sources(self, db, image_id=None):
        query = "SELECT image_id, source_system, external_id, tags FROM image_business_sources"
        args = ()
        if image_id is not None:
            query += " WHERE image_id = ?"
            args = (image_id,)
        rows = db.execute(query + " ORDER BY source_system, external_id", args)
        sources = defaultdict(list)
        for row in rows:
            sources[row["image_id"]].append({
                "source_system": row["source_system"],
                "external_id": row["external_id"],
                "tags": json.loads(row["tags"]),
            })
        return sources

    def _get(self, db, image_id):
        row = db.execute(f"SELECT {METADATA} FROM images WHERE id = ?", (image_id,)).fetchone()
        if row is None:
            return None
        return _public(row, self._business_sources(db, image_id).get(image_id, []))

    def images(self):
        with closing(self._connect()) as db, db:
            db.execute("BEGIN")
            sources = self._business_sources(db)
            rows = db.execute(f"SELECT {METADATA} FROM images ORDER BY created_at DESC, id")
            return [_public(row, sources.get(row["id"], [])) for row in rows]

    def image(self, image_id):
        with closing(self._connect()) as db, db:
            db.execute("BEGIN")
            return self._get(db, image_id)

    def _insert_image(self, db, prepared, now):
        image_id, filename, width, height, payload, preview = prepared
        inserted = db.execute("""
            INSERT INTO images(id, filename, width, height, created_at, updated_at, original, preview)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING
        """, (image_id, filename, width, height, now, now, payload, preview))
        return bool(inserted.rowcount)

    def add_image(self, filename, payload):
        prepared = _prepare_image(filename, payload)
        with closing(self._connect()) as db, db:
            self._insert_image(db, prepared, _timestamp())
            return self._get(db, prepared[0])

    def import_business_image(self, filename, payload, source_system, external_id, tags):
        source_system = _safe_text(source_system, "来源系统", 80)
        external_id = _safe_text(external_id, "业务图片编号", 160)
        tags = _clean_tags(tags)
        tags_json = json.dumps(tags, ensure_ascii=False)
        prepared = _prepare_image(filename, payload)
        image_id = prepared[0]
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("""
                SELECT image_id, tags FROM image_business_sources WHERE source_system = ? AND external_id = ?
            """, (source_system, external_id)).fetchone()
            if existing is not None and existing["image_id"] != image_id:
                raise BusinessImageConflict(self._get(db, existing["image_id"]))
            now = _timestamp()
            if existing is None or existing["tags"] != tags_json:
                created = self._insert_image(db, prepared, now)
                db.execute("""
                    INSERT INTO image_business_sources(source_system, external_id, image_id, tags)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(source_system, external_id) DO UPDATE SET tags = excluded.tags
                """, (source_system, external_id, image_id, tags_json))
                if tags or (existing is not None and json.loads(existing["tags"])):
                    db.execute("UPDATE images SET review_status = 'pending', reviewed_at = NULL WHERE id = ?", (image_id,))
                if not created:
                    db.execute("UPDATE images SET revision = revision + 1, updated_at = ? WHERE id = ?", (now, image_id))
            return self._get(db, image_id)

    def preview(self, image_id):
        with closing(self._connect()) as db:
            row = db.execute("SELECT preview FROM images WHERE id = ?", (image_id,)).fetchone()
            return (row[0], "image/webp") if row is not None else None

    def _update_image(self, image_id, revision, now, **changes):
        if type(revision) is not int or not 1 <= revision < (2**63 - 1):
            raise ValueError("图片版本无效，请刷新后再保存。")
        assignments = ", ".join(f"{column} = ?" for column in changes)
        with closing(self._connect()) as db, db:
            updated = db.execute(f"""
                UPDATE images SET {assignments}, revision = revision + 1, updated_at = ?
                WHERE id = ? AND revision = ?
            """, (*changes.values(), now, image_id, revision))
            current = self._get(db, image_id)
            if current is not None and updated.rowcount == 0:
                raise TagConflict(current)
            return current

    def save_suggestions(self, image_id, tags, model, revision):
        model = _safe_text(model, "建议模型名称", 120)
        tags_json = json.dumps(_clean_tags(tags), ensure_ascii=False)
        now = _timestamp()
        return self._update_image(image_id, revision, now, suggested_tags=tags_json, suggested_model=model,
                                  suggested_at=now, review_status="pending", reviewed_at=None)

    def set_tags(self, image_id, tags, revision, review=False):
        if type(review) is not bool:
            raise ValueError("复核标记必须为布尔值。")
        tags_json = json.dumps(_clean_tags(tags), ensure_ascii=False)
        now = _timestamp()
        changes = {"tags": tags_json}
        if review:
            changes.update(review_status="reviewed", reviewed_at=now)
        return self._update_image(image_id, revision, now, **changes)
