#!/usr/bin/env python3
"""
AH-02 唯一公共群前端原型 · 本地零依赖预览服务（含可选 AH-01 只读实证 JSON 桥接）
用法:
  python web/serve.py --port 4173
  python web/serve.py --port 4173 --ah01-evidence "<AH-01 脱敏证据 JSON 路径>"
"""

import argparse
import functools
import http.server
import json
import os
import socketserver


# 证据路径只从参数或环境变量读，不写死本机路径
DEFAULT_AH01_EVIDENCE = os.environ.get("HUB_AH01_EVIDENCE", "")


class Ah02Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, directory=None, ah01_evidence_path=None, **kwargs):
        self.ah01_evidence_path = ah01_evidence_path
        super().__init__(*args, directory=directory, **kwargs)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        super().end_headers()

    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] == "/api/ah01/e1-e3":
            self._serve_ah01_evidence()
            return
        super().do_GET()

    def _serve_ah01_evidence(self) -> None:
        path = self.ah01_evidence_path
        if not path or not os.path.isfile(path):
            body = json.dumps(
                {
                    "ok": False,
                    "error": "未找到 AH-01 只读实证文件（请通过 --ah01-evidence 指定 e1-e3.json 路径）",
                },
                ensure_ascii=False,
            ).encode("utf-8")
            self.send_response(404)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        with open(path, "rb") as f:
            raw = f.read()
        data = json.loads(raw.decode("utf-8"))
        envelope = {
            "ok": True,
            "sourceCommit": "3a788193305950479f92c9b41e51b3323f173ded",
            "contractBlob": "583e26b5769c023571475abb91b653c374d01199",
            "readOnly": True,
            "evidence": data,
        }
        body = json.dumps(envelope, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve AH-02 Public Group UI prototype")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=4173, help="Bind port (default: 4173)")
    parser.add_argument(
        "--ah01-evidence",
        default=DEFAULT_AH01_EVIDENCE,
        help="Optional read-only path to AH-01 e1-e3.json",
    )
    args = parser.parse_args()

    web_dir = os.path.dirname(os.path.abspath(__file__))
    handler = functools.partial(
        Ah02Handler,
        directory=web_dir,
        ah01_evidence_path=args.ah01_evidence,
    )

    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer((args.host, args.port), handler) as httpd:
        url = f"http://{args.host}:{args.port}/"
        has_ah01 = bool(args.ah01_evidence and os.path.isfile(args.ah01_evidence))
        print(f"[AH-02 Public Group UI] Serving {web_dir}")
        print(f"[AH-02 Public Group UI] Open in browser: {url}")
        print(f"[AH-02 Public Group UI] AH-01 read-only evidence mounted: {has_ah01}")
        print("[AH-02 Public Group UI] Press Ctrl+C to stop.")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")


if __name__ == "__main__":
    main()
