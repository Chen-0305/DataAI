"""DataAI's local HTTP application. Run with Python 3.10 or newer."""

import argparse
import base64
import binascii
import csv
import hashlib
import json
import os
import re
import socket
import sqlite3
import sys
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address, IPv4Interface
from pathlib import Path
from threading import Lock, Thread
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlsplit
from urllib.request import Request, build_opener

from data_store import Store, cleaning_preview, sample_rows
from document_extract import DOCUMENT_FORMATS
from governance_store import GovernanceConflict, GovernanceStore
from image_store import BusinessImageConflict, IMAGE_EXTENSIONS, ImageStore, TagConflict
from intelligence import NoRedirect, Qwen, ServiceError, ask
from workflow_evaluation import run_evaluation
from workflow_store import WorkflowStore


ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
ORDERS_BYTES = 5 * 1024 * 1024
DOCUMENT_BYTES = 10 * 1024 * 1024
IMAGE_BYTES = 10 * 1024 * 1024
IMAGE_DETAIL_PATH = re.compile(r"/api/images/([0-9a-f]{64})")
IMAGE_PREVIEW_PATH = re.compile(r"/api/images/([0-9a-f]{64})/preview")
IMAGE_TAGS_PATH = re.compile(r"/api/images/([0-9a-f]{64})/tags")
IMAGE_SUGGEST_PATH = re.compile(r"/api/images/([0-9a-f]{64})/suggest")
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/governance.css": ("governance.css", "text/css; charset=utf-8"),
    "/governance.js": ("governance.js", "application/javascript; charset=utf-8"),
    "/governance-checks.js": ("governance-checks.js", "application/javascript; charset=utf-8"),
    "/dongfang-xuanjia.png": ("dongfang-xuanjia.png", "image/png"),
}
IMPORT_TRACE_PATH = re.compile(r"/api/imports/([1-9][0-9]{0,17})/trace")
DATASET_PATH = re.compile(r"/api/workflow/datasets/([1-9][0-9]{0,17})(?:/(download|deliver|training))?")
TRAINING_MANIFEST_PATH = re.compile(r"/api/workflow/training/([1-9][0-9]{0,17})/manifest")


class BusinessSource:
    def __init__(self, url):
        self.url = url
        self.token = os.environ.get("DATAAI_ORDERS_TOKEN", "").strip()
        if not url:
            self.name = "模拟业务系统"
            return
        endpoint = urlsplit(url)
        loopback = endpoint.hostname in {"127.0.0.1", "localhost", "::1"}
        if (not endpoint.hostname or endpoint.username is not None or endpoint.fragment
                or not (endpoint.scheme == "https" or (endpoint.scheme == "http" and loopback))):
            raise ValueError("业务系统地址需使用 HTTPS，或使用本机 HTTP 地址。")
        self.name = "业务系统接口"

    @property
    def mode(self):
        return "live" if self.url else "demo"

    def pull(self):
        if not self.url:
            return sample_rows()
        headers = {"Accept": "application/json"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        try:
            with build_opener(NoRedirect()).open(Request(self.url, headers=headers), timeout=12) as response:
                body = response.read(ORDERS_BYTES + 1)
        except HTTPError as error:
            status = error.code
            error.close()
            raise ServiceError(f"业务系统返回 HTTP {status}，无法同步。", 502) from None
        except (URLError, OSError):
            raise ServiceError("连接业务系统失败或超时。", 502) from None
        if len(body) > ORDERS_BYTES:
            raise ServiceError("单次同步最多支持 5 MiB 业务数据。", 413)
        try:
            records = json.loads(body)
        except ValueError:
            raise ServiceError("业务系统没有返回有效的 JSON。", 502) from None
        if isinstance(records, dict):
            records = records.get("orders")
        if not isinstance(records, list):
            raise ServiceError("业务系统 JSON 需提供订单数组，或在 orders 字段下提供数组。", 502)
        return records


class ImageTagger:
    def __init__(self, images, qwen):
        self.images = images
        self.qwen = qwen
        self.lock = Lock()
        self.active = set()

    def suggest(self, image_id, revision):
        if type(revision) is not int or revision < 1:
            raise ServiceError("图片版本无效，请刷新后再生成标签。")
        with self.lock:
            if image_id in self.active:
                raise ServiceError("这张图片正在生成标签，请稍后重新读取。", 429)
            if len(self.active) >= 2:
                raise ServiceError("正在处理其他图片，请稍后再生成标签。", 429)
            self.active.add(image_id)
        try:
            image = self.images.image(image_id)
            if image is None:
                raise ServiceError("找不到该图片。", 404)
            if image["revision"] != revision:
                raise TagConflict(image)
            preview = self.images.preview(image_id)
            if preview is None:
                raise ServiceError("找不到该图片的预览。", 404)
            content, mime = preview
            tags = self.qwen.suggest_image_tags(content, mime)
            updated = self.images.save_suggestions(image_id, tags, self.qwen.model, revision)
            if updated is None:
                raise ServiceError("找不到该图片。", 404)
            return updated
        finally:
            with self.lock:
                self.active.remove(image_id)


class WorkflowService:
    def __init__(self, db_path, qwen):
        self.store = WorkflowStore(db_path)
        self.qwen = qwen
        self.evaluation_lock = Lock()

    def evaluate(self, dataset_id):
        if type(dataset_id) is not int or not 1 <= dataset_id < 10**18:
            raise ServiceError("请选择一个评测数据集。")
        dataset = self.store.dataset(dataset_id)
        if dataset is None:
            raise ServiceError("找不到该数据集。", 404)
        if dataset["kind"] != "evaluation":
            raise ServiceError("请选择评测数据集运行模型评测。")
        if not self.qwen.configured:
            raise ServiceError("百炼 API Key 尚未配置，暂时无法运行千问评测。", 503)
        if not self.evaluation_lock.acquire(blocking=False):
            raise ServiceError("已有评测在运行，请稍后重试。", 429)
        try:
            report = run_evaluation(self.qwen, self.store.dataset_records(dataset_id))
            return self.store.record_evaluation(dataset_id, report)
        finally:
            self.evaluation_lock.release()


class Application(ThreadingHTTPServer):
    def __init__(self, port, store, db_path, source, qwen, *, lan=None, image_tagger=None, workflow=None):
        self.store = store
        self.governance = GovernanceStore(db_path)
        self.workflow = workflow if workflow is not None else WorkflowService(db_path, qwen)
        self.image_tagger = image_tagger if image_tagger is not None else ImageTagger(ImageStore(db_path), qwen)
        self.images = self.image_tagger.images
        self.db_path = db_path
        self.source = source
        self.qwen = qwen
        self.lan_network = lan.network if lan else None
        address = str(lan.ip) if lan else "127.0.0.1"
        super().__init__((address, port), Handler)
        self.allowed_hosts = {f"{address}:{self.server_port}"}
        if lan is None:
            self.allowed_hosts.add(f"localhost:{self.server_port}")

    def verify_request(self, request, client_address):
        return self.lan_network is None or IPv4Address(client_address[0]) in self.lan_network

    def sync(self):
        return self.store.ingest_orders(self.source.name, self.source.pull())


class Handler(BaseHTTPRequestHandler):
    server_version = "DataAI"
    sys_version = ""
    timeout = 75

    def log_message(self, format, *args):
        pass

    def run_route(self, route):
        try:
            host = self.headers.get("Host", "")
            origin = self.headers.get("Origin")
            if host not in self.server.allowed_hosts or (origin and origin != f"http://{host}"):
                raise ServiceError("请使用当前工作台的访问地址。", 403)
            route(urlsplit(self.path).path)
        except ServiceError as error:
            self.write_json({"error": str(error)}, error.status)
        except (TagConflict, BusinessImageConflict, GovernanceConflict) as error:
            self.write_json({"error": str(error)}, 409)
        except (ValueError, csv.Error) as error:
            self.write_json({"error": str(error)}, 400)
        except (ConnectionError, socket.timeout):
            pass
        except sqlite3.Error:
            self.write_json({"error": "本地数据库暂时不可用。"}, 503)
        except Exception as error:
            print(f"Unexpected error: {type(error).__name__}", file=sys.stderr, flush=True)
            self.write_json({"error": "本地服务发生错误，请重试。"}, 500)

    def do_GET(self):
        self.run_route(self.get)

    def do_POST(self):
        self.run_route(self.post)

    def get(self, path):
        store = self.server.store
        if path == "/api/status":
            self.write_json({
                "app": "dataai-local",
                "model": self.server.qwen.model,
                "configured": self.server.qwen.configured,
                "sync_mode": self.server.source.mode,
                "data": store.status(),
                "documents": store.documents(),
                "document_formats": sorted(DOCUMENT_FORMATS),
            })
        elif path == "/api/demo/orders":
            self.write_json({"orders": sample_rows()})
        elif path == "/api/demo/cleaning":
            self.write_json({"import": cleaning_preview()})
        elif path == "/api/governance":
            self.write_json(self.server.governance.overview())
        elif path == "/api/workflow":
            self.write_json(self.server.workflow.store.overview())
        elif (dataset_path := DATASET_PATH.fullmatch(path)) and dataset_path[2] in {None, "download"}:
            workflow = self.server.workflow.store
            dataset_id = int(dataset_path[1])
            dataset = workflow.dataset(dataset_id)
            if dataset is None:
                raise ServiceError("找不到该数据集。", 404)
            if dataset_path[2] is None:
                self.write_json({"dataset": dataset})
            else:
                records = workflow.dataset_records(dataset_id)
                ndjson = "".join(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n" for record in records)
                filename = f"dataai-{dataset['kind']}-v{dataset['version']}.jsonl"
                self.write_body(ndjson.encode("utf-8"), "application/x-ndjson; charset=utf-8", download_name=filename)
        elif match := TRAINING_MANIFEST_PATH.fullmatch(path):
            training = self.server.workflow.store.training(int(match[1]))
            if training is None:
                raise ServiceError("找不到该训练准备记录。", 404)
            manifest = json.dumps(training["manifest"], ensure_ascii=False, indent=2).encode("utf-8")
            self.write_body(manifest, "application/json; charset=utf-8", download_name=f"dataai-training-{training['id']}.json")
        elif match := IMPORT_TRACE_PATH.fullmatch(path):
            paging = parse_qs(urlsplit(self.path).query, keep_blank_values=True, max_num_fields=8)
            offset = self.trace_page_value(paging, "offset", "0")
            limit = self.trace_page_value(paging, "limit", "25")
            if not 1 <= limit <= 100:
                raise ServiceError("每页可查看 1 到 100 行明细。")
            rows = store.trace_rows(int(match[1]), offset, limit)
            if rows is None:
                raise ServiceError("该批次没有可读取的全量明细。", 404)
            self.write_json(rows)
        elif path == "/api/images":
            self.write_json({"images": self.server.images.images()})
        elif match := IMAGE_DETAIL_PATH.fullmatch(path):
            image = self.server.images.image(match[1])
            if image is None:
                raise ServiceError("找不到该图片。", 404)
            self.write_json({"image": image})
        elif match := IMAGE_PREVIEW_PATH.fullmatch(path):
            preview = self.server.images.preview(match[1])
            if preview is None:
                raise ServiceError("找不到该图片。", 404)
            content, mime = preview
            self.write_body(content, mime)
        elif path.startswith("/api/documents/"):
            part = unquote(path.removeprefix("/api/documents/"))
            if not re.fullmatch(r"[\w-]{1,64}", part):
                raise ServiceError("找不到该知识文档。", 404)
            document = store.document(part)
            if document is None:
                raise ServiceError("找不到该知识文档。", 404)
            self.write_json(document)
        elif path in STATIC:
            filename, content_type = STATIC[path]
            self.write_body((WEB / filename).read_bytes(), content_type)
        else:
            raise ServiceError("找不到该地址。", 404)

    def post(self, path):
        store = self.server.store
        if path == "/api/ask":
            question = self.read_json(12_288).get("question")
            if not isinstance(question, str) or not 1 <= len(question.strip()) <= 500:
                raise ServiceError("请输入 1 到 500 字的问题。")
            self.write_json(ask(question.strip(), store, self.server.db_path, self.server.qwen))
        elif path == "/api/sync":
            self.read_json(1024)
            self.write_json({"import": self.server.sync()})
        elif path == "/api/governance":
            self.write_json(self.server.governance.update(self.read_json(8192)))
        elif path == "/api/import/orders":
            filename, content = self.read_upload(ORDERS_BYTES, {".csv"})
            self.write_json({"import": store.import_csv(filename, content)})
        elif path == "/api/import/documents":
            filename, content = self.read_document()
            self.write_json({"document": store.add_document(filename, content)}, 201)
        elif path == "/api/workflow/datasets":
            payload = self.read_json(2048)
            dataset = self.server.workflow.store.create_dataset(payload.get("kind"))
            self.write_json({"dataset": dataset}, 201)
        elif path == "/api/workflow/evaluations":
            payload = self.read_json(2048)
            evaluation = self.server.workflow.evaluate(payload.get("dataset_id"))
            self.write_json({"evaluation": evaluation}, 201)
        elif (dataset_path := DATASET_PATH.fullmatch(path)) and dataset_path[2] in {"deliver", "training"}:
            self.read_json(2048)
            workflow = self.server.workflow.store
            dataset_id = int(dataset_path[1])
            if dataset_path[2] == "deliver":
                key, record = "delivery", workflow.record_delivery(dataset_id)
            else:
                key, record = "training", workflow.prepare_training(dataset_id)
            if record is None:
                raise ServiceError("找不到该数据集。", 404)
            self.write_json({key: record}, 201)
        elif path == "/api/images":
            filename, content = self.read_upload(IMAGE_BYTES, IMAGE_EXTENSIONS)
            self.write_json({"image": self.server.images.add_image(filename, content)}, 201)
        elif path == "/api/import/images":
            self.import_business_image()
        elif match := IMAGE_SUGGEST_PATH.fullmatch(path):
            payload = self.read_json(1024)
            image = self.server.image_tagger.suggest(match[1], payload.get("revision"))
            self.write_json({"image": image})
        elif match := IMAGE_TAGS_PATH.fullmatch(path):
            payload = self.read_json(16_384)
            image = self.server.images.set_tags(
                match[1], payload.get("tags"), payload.get("revision"), review=payload.get("review", False)
            )
            if image is None:
                raise ServiceError("找不到该图片。", 404)
            self.write_json({"image": image})
        else:
            raise ServiceError("找不到该地址。", 404)

    def import_business_image(self):
        content_type = self.headers.get_content_type()
        if content_type == "application/json":
            metadata = self.read_json(((IMAGE_BYTES + 2) // 3) * 4 + 16_384)
            filename, content = self.decode_upload(metadata, IMAGE_BYTES, IMAGE_EXTENSIONS)
        elif content_type == "application/octet-stream":
            params = parse_qs(urlsplit(self.path).query, keep_blank_values=True, max_num_fields=8)
            if any(len(values) != 1 for values in params.values()):
                raise ServiceError("图片接口的同一参数只可出现一次。")
            metadata = {key: values[0] for key, values in params.items()}
            auto_label = metadata.get("auto_label", "false")
            if auto_label not in {"true", "false"}:
                raise ServiceError("auto_label 需为 true 或 false。")
            metadata["auto_label"] = auto_label == "true"
            filename = self.upload_filename(metadata.get("filename"), IMAGE_EXTENSIONS)
            content = self.read_body(IMAGE_BYTES)
        else:
            raise ServiceError("图片接口接受 JSON 或 application/octet-stream 文件。", 415)
        auto_label = metadata.get("auto_label", False)
        if type(auto_label) is not bool:
            raise ServiceError("auto_label 需为 true 或 false。")
        images = self.server.images
        image = images.import_business_image(
            filename, content, metadata.get("source_system", "业务系统"), metadata.get("external_id"), metadata.get("tags", [])
        )
        result = {"image": image}
        if auto_label and not image["suggested_at"]:
            try:
                result["image"] = self.server.image_tagger.suggest(image["id"], image["revision"])
            except (ServiceError, TagConflict) as error:
                result["image"] = images.image(image["id"])
                result["tagging_error"] = str(error)
        self.write_json(result, 201)

    def read_body(self, max_length):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ServiceError("请求内容长度无效。") from None
        if length <= 0:
            raise ServiceError("请求内容为空。")
        if length > max_length:
            raise ServiceError("请求或上传文件超过大小限制。", 413)
        body = self.rfile.read(length)
        if len(body) != length:
            raise ServiceError("请求内容未完整传输。")
        return body

    @staticmethod
    def trace_page_value(paging, field, default):
        values = paging.get(field, [default])
        if len(values) != 1 or not re.fullmatch(r"[0-9]{1,12}", values[0]):
            raise ServiceError("清洗明细的分页参数无效。")
        return int(values[0])

    def read_json(self, max_length):
        if self.headers.get_content_type() != "application/json":
            raise ServiceError("请求格式需为 JSON。", 415)
        try:
            received = json.loads(self.read_body(max_length).decode("utf-8"))
        except (UnicodeError, json.JSONDecodeError):
            raise ServiceError("请求内容需要使用 UTF-8 JSON。") from None
        if not isinstance(received, dict):
            raise ServiceError("请求内容需为 JSON 对象。")
        return received

    def read_upload(self, max_size, extensions):
        upload = self.read_json(((max_size + 2) // 3) * 4 + 4096)
        return self.decode_upload(upload, max_size, extensions)

    def decode_upload(self, upload, max_size, extensions):
        encoded = upload.get("content_b64")
        if not isinstance(encoded, str):
            raise ServiceError("没有找到要上传的文件。")
        filename = self.upload_filename(upload.get("filename"), extensions)
        try:
            content = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise ServiceError("上传内容无法解码。") from None
        if not content:
            raise ServiceError("上传文件为空。")
        if len(content) > max_size:
            raise ServiceError("文件超过上传大小限制。", 413)
        return filename, content

    def read_document(self):
        content_type = self.headers.get_content_type()
        if content_type == "application/json":
            return self.read_upload(DOCUMENT_BYTES, DOCUMENT_FORMATS)
        if content_type != "application/octet-stream":
            raise ServiceError("资料接口接受 JSON 或 application/octet-stream 文件。", 415)
        filenames = parse_qs(urlsplit(self.path).query, max_num_fields=8).get("filename", [])
        if len(filenames) != 1:
            raise ServiceError("请在 filename 参数中提供一个带扩展名的文件名。")
        filename = self.upload_filename(filenames[0], DOCUMENT_FORMATS)
        return filename, self.read_body(DOCUMENT_BYTES)

    def upload_filename(self, filename, extensions):
        if not isinstance(filename, str):
            raise ServiceError("没有找到要上传的文件。")
        filename = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()
        if (not 1 <= len(filename) <= 150 or any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in filename)
                or Path(filename).suffix.lower() not in extensions):
            formats = "、".join(sorted(extensions))
            raise ServiceError(f"请选择 {formats} 文件。")
        return filename

    def write_json(self, obj, status=200):
        return self.write_body(json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", status)

    def write_body(self, body, content_type, status=200, *, download_name=None):
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            if download_name:
                self.send_header("Content-Disposition", f'attachment; filename="{download_name}"')
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'")
            self.end_headers()
            self.wfile.write(body)
        except (ConnectionError, socket.timeout):
            pass


def cli():
    parser = argparse.ArgumentParser(description="Run the local DataAI dashboard.")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--lan", type=IPv4Interface, metavar="IP/PREFIX", help="Also listen on this LAN interface and accept its subnet.")
    parser.add_argument("--credentials-file", type=Path)
    parser.add_argument("--orders-url", default=os.environ.get("DATAAI_ORDERS_URL", "").strip())
    parser.add_argument("--db", type=Path, help="Override the local SQLite file.")
    args = parser.parse_args()
    try:
        source = BusinessSource(args.orders_url)
        qwen = Qwen.from_environment(args.credentials_file)
        name = "dataai.sqlite3"
        if source.url:
            digest = hashlib.sha256(source.url.encode("utf-8")).hexdigest()[:12]
            name = f"dataai-live-{digest}.sqlite3"
        db_path = (args.db or ROOT / ".local" / name).resolve()
        db_path.parent.mkdir(parents=True, exist_ok=True)
        with ExitStack() as servers:
            store = Store(db_path)
            image_tagger = ImageTagger(ImageStore(db_path), qwen)
            workflow = WorkflowService(db_path, qwen)
            app = servers.enter_context(Application(args.port, store, db_path, source, qwen, image_tagger=image_tagger, workflow=workflow))
            lan = None
            if args.lan:
                if args.lan.ip.is_loopback or args.lan.ip.is_unspecified or args.lan.ip.is_multicast:
                    raise ValueError("局域网地址必须是当前网卡的 IPv4 地址。")
                lan = servers.enter_context(Application(app.server_port, store, db_path, source, qwen, lan=args.lan,
                                                        image_tagger=image_tagger, workflow=workflow))
            if source.mode == "demo" and app.store.status()["last_import"] is None:
                app.sync()
            if lan:
                runner = Thread(target=lan.serve_forever, daemon=True)
                runner.start()
                servers.callback(lan.shutdown)
                print(f"DataAI LAN ready at http://{args.lan.ip}:{app.server_port}/", flush=True)
            print(f"DataAI ready at http://127.0.0.1:{app.server_port}/", flush=True)
            app.serve_forever()
    except KeyboardInterrupt:
        return 0
    except (OSError, ValueError, sqlite3.Error) as error:
        message = str(error) if isinstance(error, ValueError) else f"{type(error).__name__}: {getattr(error, 'errno', '')}"
        print(f"DataAI startup failed: {message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(cli())
