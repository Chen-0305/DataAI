"""Small, revisioned governance catalog shared by users of the local workspace."""

import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path


DEFAULTS = Path(__file__).with_name("governance_defaults.json")
CATEGORIES = ("命名规范", "指标口径", "质量要求", "数据安全")
SCOPES = ("业务订单", "知识文档", "业务图片", "全部数据")
RULES = ("acceptance", "duplicate", "documents", "images")
STANDARD_KEYS = {"name", "category", "scope", "description", "enabled"}


class GovernanceConflict(Exception):
    """A different client has already updated the catalog."""


def _text(value, label, limit, *, multiline=False):
    text = value.strip() if isinstance(value, str) else ""
    if not 1 <= len(text) <= limit:
        raise ValueError(f"{label}须为 1 至 {limit} 个字。")
    if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]", text) or (
            not multiline and re.search(r"[\r\n\t]", text)):
        raise ValueError(f"{label}含有无效字符。")
    if re.search(r"\bsk-[a-zA-Z0-9_-]{16,}", text, re.ASCII):
        raise ValueError("请移除疑似密钥后再保存。")
    return text


def _save_standard(state, item):
    if not isinstance(item, dict) or set(item) not in (STANDARD_KEYS, STANDARD_KEYS | {"id"}):
        raise ValueError("请填写完整的规范。")
    if item["category"] not in CATEGORIES or item["scope"] not in SCOPES or type(item["enabled"]) is not bool:
        raise ValueError("请检查规范的分类、适用范围和状态。")
    standard = {
        **item,
        "name": _text(item["name"], "规范名称", 50),
        "description": _text(item["description"], "规范说明", 500, multiline=True),
    }
    standards = state["standards"]
    for row in standards:
        if (row["id"] != item.get("id") and row["scope"] == standard["scope"]
                and row["name"] == standard["name"]):
            raise ValueError("同一适用范围内已有同名规范。")
    if "id" not in item:
        standards.insert(0, {**standard, "id": f"custom-{state['revision']}"})
        return
    for index, row in enumerate(standards):
        if row["id"] == item["id"]:
            standards[index] = standard
            return
    raise ValueError("未找到该规范，请刷新后重试。")


class GovernanceStore:
    def __init__(self, db_path):
        self.db_path = db_path
        with closing(sqlite3.connect(db_path, timeout=8)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS governance (
                id INTEGER PRIMARY KEY CHECK (id = 1), catalog TEXT NOT NULL
            )""")
            db.execute("INSERT OR IGNORE INTO governance (id, catalog) VALUES (1, ?)",
                       (DEFAULTS.read_text(encoding="utf-8"),))

    @staticmethod
    def _read(db):
        return json.loads(db.execute("SELECT catalog FROM governance WHERE id = 1").fetchone()[0])

    def overview(self):
        with closing(sqlite3.connect(self.db_path, timeout=8)) as db:
            return self._read(db)

    def update(self, payload):
        if not isinstance(payload, dict) or type(payload.get("revision")) is not int or payload["revision"] < 1:
            raise ValueError("治理配置版本无效，请刷新后重试。")
        with closing(sqlite3.connect(self.db_path, timeout=8)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            state = self._read(db)
            if payload["revision"] != state["revision"]:
                raise GovernanceConflict("治理配置已更新，请刷新后重试。")
            if set(payload) == {"revision", "standard"}:
                _save_standard(state, payload["standard"])
            elif set(payload) == {"revision", "rule", "enabled"}:
                if payload["rule"] not in RULES or type(payload["enabled"]) is not bool:
                    raise ValueError("请检查治理规则和状态。")
                disabled = [rule for rule in state["disabled_rules"] if rule != payload["rule"]]
                if not payload["enabled"]:
                    disabled.append(payload["rule"])
                state["disabled_rules"] = disabled
            else:
                raise ValueError("请提交一项规范或规则变更。")
            state["revision"] += 1
            db.execute("UPDATE governance SET catalog = ? WHERE id = 1", (json.dumps(state, ensure_ascii=False),))
            return state
