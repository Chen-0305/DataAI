"""Build the public browser demo using an isolated database and the bundled samples."""

import hashlib
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from data_store import COLUMNS, STATUSES, Store, sample_rows
from image_store import ImageStore
from intelligence import IMAGE_TAG_PROMPT, MODEL
from workflow_evaluation import evaluation_cases, run_evaluation
from workflow_store import WorkflowStore


ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
PAGES = ROOT / "pages"
OUTPUT = ROOT / "dist"
LOGO = "dongfang-xuanjia.png"
SCRIPTS = ("orders.js", "workflow.js", "answers.js", "tagging.js", "demo.js")
SHARED_SCRIPTS = ("governance-checks.js", "governance.js", "app.js")
TRIAL_ORIGIN = "https://dataai-label-48h-7m9q.cwenbin689.chatgpt.site"
TRIAL_END = datetime(2026, 12, 30, 7, 45, tzinfo=timezone.utc)


class SampleAnswers:
    """Score recorded predictions with the same grading code as the live application."""

    def __init__(self, sample):
        self.model = sample["model"] + " · 样例回放"
        self.answers = {case["question"]: sample["predictions"][case["id"]] for case in evaluation_cases()}

    def complete(self, system, payload, *, structured):
        return {"labels": self.answers[payload["问题"]]}


def create_seed(db):
    sample = json.loads((PAGES / "sample-results.json").read_text(encoding="utf-8"))
    storage = Store(db)
    images = ImageStore(db)
    versions = WorkflowStore(db)
    rows = sample_rows()
    batch = storage.ingest_orders("模拟业务系统", rows)
    trace = storage.trace_rows(batch["trace"]["import_id"], 0, len(rows))["rows"]
    documents = storage.documents()

    image = images.import_business_image(LOGO, (WEB / LOGO).read_bytes(), "演示素材库", "logo-01", ["品牌标志"])
    image = images.save_suggestions(image["id"], sample["suggestions"], sample["model"], image["revision"])
    image = images.set_tags(image["id"], ["品牌标志", "蓝绿渐变"], image["revision"], review=True)
    image.update(image_ref=LOGO, suggested_at=sample["suggested_at"])

    records = {}
    for kind in ("pretrain", "rag", "image_labels", "sft", "evaluation", "orders"):
        dataset = versions.create_dataset(kind)
        dataset_id = dataset["id"]
        records[dataset_id] = versions.dataset_records(dataset_id)
        if kind == "sft":
            versions.record_delivery(dataset_id)
            versions.prepare_training(dataset_id)
        if kind == "evaluation":
            report = run_evaluation(SampleAnswers(sample), records[dataset_id])
            versions.record_evaluation(dataset_id, report)

    workflow = versions.overview()
    workflow["evaluations"][0]["created_at"] = sample["evaluated_at"]
    for dataset in workflow["datasets"]:
        if dataset["kind"] == "image_labels":
            records[dataset["id"]][0]["image_ref"] = LOGO
            dataset["preview"] = records[dataset["id"]]
    return {
        "status": {"configured": False, "sync_mode": "demo", "model": MODEL,
                   "data": storage.status(), "documents": documents},
        "workflow": workflow, "records": records, "images": [image], "tagPrompt": IMAGE_TAG_PROMPT,
        "governance": json.loads((ROOT / "governance_defaults.json").read_text(encoding="utf-8")),
        "documents": [storage.document(doc["id"]) for doc in documents],
        "rows": rows, "columns": COLUMNS, "statuses": STATUSES, "trace": trace,
    }


def public_html(trial_enabled):
    html = (WEB / "index.html").read_text(encoding="utf-8")
    def asset(name):
        revision = hashlib.sha256((OUTPUT / name).read_bytes()).hexdigest()[:12]
        return f"{name}?v={revision}"
    scripts = [f'<script src="{asset(name)}" defer></script>' for name in ("seed.js", *SCRIPTS, *SHARED_SCRIPTS)]
    extra_origin = f" {TRIAL_ORIGIN}" if trial_enabled else ""
    policy = (f"default-src 'self'; connect-src 'self' https://*.aliyuncs.com{extra_origin}; "
              "img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
              "base-uri 'none'; object-src 'none'; form-action 'none'")
    file_input = """<label class="field-label">实时标注用的百炼密钥 CSV
          <input type="file" id="demo-credentials" accept=".csv" autocomplete="off">
        </label>"""
    replacements = {
        '<link rel="stylesheet" href="/styles.css">':
            f'<meta http-equiv="Content-Security-Policy" content="{policy}">\n  <link rel="stylesheet" href="{asset("styles.css")}">',
        '<link rel="stylesheet" href="/governance.css">': f'<link rel="stylesheet" href="{asset("governance.css")}">',
        "\n  ".join(f'<script src="/{name}" defer></script>' for name in SHARED_SCRIPTS): "\n  ".join(scripts),
        f'src="/{LOGO}"': f'src="{LOGO}"',
        '本机数据存储</strong><small>SQLite': '在线演示</strong><small>刷新后恢复样例',
        '千问智能问数': '智能问数',
        '本机订单数据': '样例订单数据',
        '查询本机数据并引用规则': '查询订单并引用示例规则',
        '运行千问评测': '回放千问评测',
        '运行评测': '评测回放',
        '点击运行后，所选版本的评测题会发送给阿里云百炼。': '回放千问在 4 道示例题上的已保存作答。',
        '文本型 PDF、DOCX、DOC、TXT、Markdown': 'TXT、Markdown',
        '扫描件、图片和音频可后续接入 OCR 与语音转写。': '本机版还支持 PDF、DOCX 和 DOC 文档。',
        'accept=".pdf,.docx,.doc,.txt,.md,.markdown"': 'accept=".txt,.md,.markdown"',
        '提取规则、制度和报表说明中的文字，存入知识库供问数引用。': '导入文本资料，在知识库预览或生成语料数据集。',
        '让千问理解你的问题，用本机数据和业务知识作答。': '在浏览器中查询订单统计和内置业务口径。',
        '问题、相关业务口径和查询结果会发送给阿里云百炼生成回答。': '在线演示使用浏览器规则计算。完整的千问问数可在本机版体验。',
        '业务系统接入</summary>': '本机版业务系统接入</summary>',
        '<button id="image-suggest-tags"': file_input + '\n        <button id="image-suggest-tags"',
        '点击生成建议后，缩略图会发送给阿里云百炼。':
            '选择自己的密钥后，点击按钮将缩略图直接发送给阿里云百炼，费用计入你的账号。关闭窗口即清空文件选择。',
    }
    for source, replacement in replacements.items():
        if source not in html:
            raise ValueError(f"Check the public template for {source}")
        html = html.replace(source, replacement)
    return html


def build():
    with TemporaryDirectory() as temp:
        seed = create_seed(Path(temp) / "samples.sqlite3")
    if datetime.now(timezone.utc) < TRIAL_END:
        seed["trial"] = {"url": TRIAL_ORIGIN + "/api/label", "expires": int(TRIAL_END.timestamp() * 1000)}
    OUTPUT.mkdir(exist_ok=True)
    for name in SCRIPTS:
        shutil.copyfile(PAGES / name, OUTPUT / name)
    for name in (*SHARED_SCRIPTS, "styles.css", "governance.css", LOGO):
        shutil.copyfile(WEB / name, OUTPUT / name)
    data = json.dumps(seed, ensure_ascii=False, separators=(",", ":"))
    (OUTPUT / "seed.js").write_text(f"const demoSeed = {data};\n", encoding="utf-8")
    (OUTPUT / "index.html").write_text(public_html("trial" in seed), encoding="utf-8")
    (OUTPUT / ".nojekyll").touch()


if __name__ == "__main__":
    build()
