"""Start the local DataAI server and open it in the default browser."""

import argparse
from http.client import HTTPConnection, HTTPException
from ipaddress import IPv4Interface
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import webbrowser


PROJECT_DIR = Path(__file__).resolve().parent
LOG_FILE = PROJECT_DIR / ".local" / "server.log"
HOST = "127.0.0.1"


def is_dataai(port, host=HOST):
    connection = HTTPConnection(host, port, timeout=0.8)
    try:
        connection.request("GET", "/api/status")
        with connection.getresponse() as response:
            if response.status != 200:
                return False
            status = json.loads(response.read(1_048_576))
    except (OSError, HTTPException, ValueError):
        return False
    finally:
        connection.close()
    return isinstance(status, dict) and status.get("app") == "dataai-local"


def has_listener(port):
    try:
        with socket.create_connection((HOST, port), timeout=0.5):
            return True
    except OSError:
        return False


def open_page(base_url, no_browser):
    print(f"本机演示页面 {base_url}")
    if no_browser:
        return
    try:
        opened = webbrowser.open(base_url, new=2)
    except (OSError, webbrowser.Error):
        opened = False
    if not opened:
        print("请在浏览器打开上面的地址。")


def main():
    parser = argparse.ArgumentParser(description="启动本机 DataAI 演示。")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--lan", type=IPv4Interface, metavar="IP/PREFIX")
    parser.add_argument("--credentials-file", type=Path)
    parser.add_argument("--orders-url")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口必须在 1 到 65535 之间。")

    base_url = f"http://{HOST}:{args.port}"
    lan_host = str(args.lan.ip) if args.lan else None
    if is_dataai(args.port):
        if lan_host and not is_dataai(args.port, lan_host):
            print("当前进程没有监听指定的局域网地址。请停止该进程后重新启动。", file=sys.stderr)
            return 1
        if args.credentials_file or args.orders_url:
            print("已复用运行中的 DataAI 服务。启动参数仅在启动新进程时生效。")
        if lan_host:
            print(f"局域网演示页面 http://{lan_host}:{args.port}/")
        open_page(base_url, args.no_browser)
        return 0
    if has_listener(args.port):
        print(f"端口 {args.port} 已被占用。可使用 --port 指定其他端口。", file=sys.stderr)
        return 1

    app_file = PROJECT_DIR / "app.py"
    if not app_file.is_file():
        print(f"找不到服务入口 {app_file}", file=sys.stderr)
        return 1

    venv_python = PROJECT_DIR / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    python = str(venv_python) if venv_python.is_file() else sys.executable
    command = [python, "-X", "utf8", "-u", str(app_file), "--port", str(args.port)]
    if args.lan:
        command.extend(["--lan", str(args.lan)])
    if args.credentials_file:
        command.extend(["--credentials-file", str(args.credentials_file.resolve())])
    if args.orders_url:
        command.extend(["--orders-url", args.orders_url])

    if os.name == "nt":
        options = {"creationflags": subprocess.CREATE_NO_WINDOW}
    else:
        options = {"start_new_session": True}

    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("ab") as log:
            process = subprocess.Popen(
                command,
                cwd=PROJECT_DIR,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                **options,
            )
    except OSError:
        print(f"无法启动 DataAI。请检查 Python 和目录权限。日志位置 {LOG_FILE}", file=sys.stderr)
        return 1

    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if is_dataai(args.port) and (not lan_host or is_dataai(args.port, lan_host)):
            if lan_host:
                print(f"局域网演示页面 http://{lan_host}:{args.port}/")
            open_page(base_url, args.no_browser)
            return 0
        if process.poll() is not None:
            break
        time.sleep(0.25)

    if process.poll() is None:
        process.terminate()
    print(f"DataAI 未能启动。请查看 {LOG_FILE}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
