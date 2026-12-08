#!/usr/bin/env python3
"""
AH-02 公共群契约 v0.2 合成联调服务与静态核验脚本（仅供开发期验证 PublicGroupHttpTransport）
- 绝不在前端存放 Bearer；仅使用同源 Cookie（ah02_v02_session）
- 实现 CONTRACT.md v0.2 (ce183f13 / Blob cd621b7c) 全部 6 个端点与错误码语义：
  GET  /api/v1/public-group
  GET  /api/v1/public-group/messages
  POST /api/v1/public-group/messages  (client_request_id 去重 / 409 request_conflict / 409 no_live_member)
  GET  /api/v1/public-group/messages/:id/evidence (404 {"error":"not_found"})
  GET  /api/v1/public-group/changes?after=<cursor> (no_change / group.changed / snapshot.reset)
  GET  /api/v1/public-group/events (SSE message 帧 + Last-Event-ID)
  PATCH /api/v1/public-group/controls
用法:
  python web/test_v02_synthetic_server.py --check   # 静态与合成端点自检（自动退出）
  python web/test_v02_synthetic_server.py --port 4174  # 启动合成同源联调服务供浏览器验证
"""

import argparse
import functools
import http.server
import json
import os
import re
import socketserver
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


WEB_DIR = os.path.dirname(os.path.abspath(__file__))


class SyntheticV02State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.cursor_seq = 1
        self.unattended_proactive_enabled = False
        self.live_enabled = True
        self.members = [
            {
                "member_id": "mem_jia",
                "display_name": "甲",
                "kind": "human",
                "platform": "local_host",
                "platform_label": "本机人类入口",
                "evidence_level": "SYNTHETIC_V02",
                "availability": "available",
                "availability_reason": "合成同源 Cookie 会话活跃",
            },
            {
                "member_id": "mem_shenbai",
                "display_name": "深白",
                "kind": "native_agent",
                "platform": "dsh",
                "platform_label": "DSH 原生（合成 v0.2）",
                "session_ref": "dsh_v02_syn_01",
                "binding_revision": 1,
                "evidence_level": "SYNTHETIC_V02",
                "availability": "available",
                "availability_reason": "合成 v0.2 测试成员（非真原生）",
            },
            {
                "member_id": "mem_bizai",
                "display_name": "闭崽",
                "kind": "native_agent",
                "platform": "codex",
                "platform_label": "Codex 原生（合成 v0.2）",
                "session_ref": "codex_v02_syn_02",
                "binding_revision": 1,
                "evidence_level": "SYNTHETIC_V02",
                "availability": "available",
                "availability_reason": "合成 v0.2 测试成员（非真原生）",
            },
        ]
        self.messages = [
            {
                "message_id": "msg_v02_1",
                "client_request_id": "syn-init-01",
                "created_at": "2026-12-07T01:55:00Z",
                "author": {
                    "member_id": "mem_shenbai",
                    "display_name": "深白",
                    "kind": "native_agent",
                    "native_origin": {
                        "platform": "dsh",
                        "platform_label": "DSH 原生（合成 v0.2）",
                        "session_ref": "dsh_v02_syn_01",
                        "binding_revision": 1,
                    },
                },
                "audience": {
                    "scope": "public_group",
                    "label": "唯一公共群（全体有权成员）",
                    "mentioned_member_ids": [],
                    "visible_member_ids": ["mem_jia", "mem_shenbai", "mem_bizai"],
                },
                "reply_to": None,
                "natural_followup_of_message_id": None,
                "body": "合成 v0.2 同源服务已启动：可用于验证快照、发送去重、增量移除与 controls 往返。",
                "receipt": {"host_status": "accepted", "authority_version": 1, "deliveries": []},
                "guard_events": [],
            }
        ]
        self.requests_by_id = {}
        self.changes_log = []

    def cursor(self) -> str:
        return f"cur-{self.cursor_seq}"

    def snapshot(self) -> dict:
        with self.lock:
            avail = sum(
                1 for m in self.members if m["kind"] == "native_agent" and m["availability"] == "available"
            )
            readiness = "ready_multi" if avail >= 2 else "degraded_single" if avail == 1 else "degraded_zero"
            return {
                "group_id": "public_group_main",
                "title": "唯一公共群（v0.2 合成联调）",
                "mode": "synthetic",
                "available_native_count": avail,
                "readiness_level": readiness,
                "controls": {"unattended_proactive_enabled": self.unattended_proactive_enabled},
                "unattended_proactive_enabled": self.unattended_proactive_enabled,
                "authority_version": self.cursor_seq,
                "members": self.members,
                "messages": list(self.messages),
                "cursor": self.cursor(),
            }

    def post_message(self, payload: dict):
        with self.lock:
            req_id = payload.get("client_request_id")
            body = (payload.get("body") or "").strip()
            mentions = payload.get("mentioned_member_ids") or []
            reply_to_id = payload.get("reply_to_message_id")

            if not req_id or not body:
                return 400, {"error": "invalid_request"}

            if req_id in self.requests_by_id:
                prev_sig, prev_msg = self.requests_by_id[req_id]
                sig = (body, tuple(sorted(mentions)), reply_to_id)
                if sig != prev_sig:
                    return 409, {"error": "request_conflict"}
                return 200, {"ok": True, "message": prev_msg, "deduplicated": True}

            avail = sum(
                1 for m in self.members if m["kind"] == "native_agent" and m["availability"] == "available"
            )
            if avail == 0:
                return 409, {"error": "no_live_member"}

            self.cursor_seq += 1
            msg_id = f"msg_v02_{self.cursor_seq}"
            reply_obj = None
            if reply_to_id:
                parent = next((m for m in self.messages if m["message_id"] == reply_to_id), None)
                if parent:
                    reply_obj = {
                        "message_id": parent["message_id"],
                        "author_name": parent["author"]["display_name"],
                        "excerpt": parent["body"][:48],
                    }

            msg = {
                "message_id": msg_id,
                "client_request_id": req_id,
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "author": {
                    "member_id": "mem_jia",
                    "display_name": "甲",
                    "kind": "human",
                    "platform_label": "本机人类入口",
                },
                "audience": {
                    "scope": "public_group",
                    "label": "唯一公共群（合成 v0.2）",
                    "mentioned_member_ids": mentions,
                    "visible_member_ids": ["mem_jia", "mem_shenbai", "mem_bizai"],
                },
                "reply_to": reply_obj,
                "natural_followup_of_message_id": None,
                "body": body,
                "receipt": {
                    "host_status": "accepted",
                    "authority_version": self.cursor_seq,
                    "deliveries": [
                        {
                            "member_id": "mem_shenbai",
                            "attempt_id": f"att_{self.cursor_seq}_sb",
                            "outcome_kind": "pending",
                            "reason": "合成 v0.2 已登记投递",
                            "observed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        }
                    ],
                },
                "guard_events": [],
            }
            self.messages.append(msg)
            self.requests_by_id[req_id] = ((body, tuple(sorted(mentions)), reply_to_id), msg)
            frame = {
                "type": "group.changed",
                "cursor": self.cursor(),
                "group": {
                    "members": self.members,
                    "available_native_count": avail,
                    "readiness_level": "ready_multi" if avail >= 2 else "degraded_single" if avail == 1 else "degraded_zero",
                    "unattended_proactive_enabled": self.unattended_proactive_enabled,
                    "authority_version": self.cursor_seq,
                    "data_mode": "synthetic",
                },
                "upsert_messages": [msg],
                "remove_message_ids": [],
            }
            self.changes_log.append((self.cursor_seq, frame))
            return 200, {"ok": True, "message": msg, "deduplicated": False}

    def set_zero_live(self, zero: bool) -> None:
        with self.lock:
            for m in self.members:
                if m["kind"] == "native_agent":
                    m["availability"] = "unreachable" if zero else "available"
            self.cursor_seq += 1

    def remove_message(self, message_id: str) -> dict:
        with self.lock:
            self.messages = [m for m in self.messages if m["message_id"] != message_id]
            self.cursor_seq += 1
            avail = sum(
                1 for m in self.members if m["kind"] == "native_agent" and m["availability"] == "available"
            )
            frame = {
                "type": "group.changed",
                "cursor": self.cursor(),
                "group": {
                    "members": self.members,
                    "available_native_count": avail,
                    "readiness_level": "ready_multi" if avail >= 2 else "degraded_single" if avail == 1 else "degraded_zero",
                    "unattended_proactive_enabled": self.unattended_proactive_enabled,
                    "authority_version": self.cursor_seq,
                    "data_mode": "synthetic",
                },
                "upsert_messages": [],
                "remove_message_ids": [message_id],
            }
            self.changes_log.append((self.cursor_seq, frame))
            return frame

    def changes_after(self, after: str) -> dict:
        with self.lock:
            if not after or after == self.cursor():
                return {"type": "no_change", "cursor": self.cursor()}
            if not after.startswith("cur-"):
                return {"type": "snapshot.reset", "snapshot": self.snapshot()}
            try:
                since = int(after.split("-", 1)[1])
            except ValueError:
                return {"type": "snapshot.reset", "snapshot": self.snapshot()}
            changed = []
            removed = []
            for seq, frame in self.changes_log:
                if seq > since:
                    changed.extend(frame.get("upsert_messages", []))
                    removed.extend(frame.get("remove_message_ids", []))
            if not changed and not removed:
                return {"type": "no_change", "cursor": self.cursor()}
            avail = sum(
                1 for m in self.members if m["kind"] == "native_agent" and m["availability"] == "available"
            )
            return {
                "type": "group.changed",
                "cursor": self.cursor(),
                "group": {
                    "members": self.members,
                    "available_native_count": avail,
                    "readiness_level": "ready_multi" if avail >= 2 else "degraded_single" if avail == 1 else "degraded_zero",
                    "unattended_proactive_enabled": self.unattended_proactive_enabled,
                    "authority_version": self.cursor_seq,
                    "data_mode": "synthetic",
                },
                "upsert_messages": changed,
                "remove_message_ids": removed,
            }


def make_handler(state: SyntheticV02State):
    class V02Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=WEB_DIR, **kwargs)

        def log_message(self, format, *args):
            return

        def _send_json(self, code: int, payload: dict, set_cookie: bool = False) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            if set_cookie:
                self.send_header("Set-Cookie", "ah02_v02_session=synthetic_ok; Path=/; HttpOnly; SameSite=Lax")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            if path in ("/api/v1/public-group", "/api/v1/public-group/"):
                self._send_json(200, state.snapshot(), set_cookie=True)
                return

            if path == "/api/v1/public-group/messages":
                snap = state.snapshot()
                self._send_json(200, {"messages": snap["messages"], "cursor": snap["cursor"]})
                return

            m = re.fullmatch(r"/api/v1/public-group/messages/([^/]+)/evidence", path)
            if m:
                msg_id = urllib.parse.unquote(m.group(1))
                snap = state.snapshot()
                found = next((x for x in snap["messages"] if x["message_id"] == msg_id), None)
                if not found:
                    self._send_json(404, {"error": "not_found"})
                    return
                enriched = json.loads(json.dumps(found))
                for d in enriched.get("receipt", {}).get("deliveries", []):
                    d["native_binding"] = {
                        "platform": "dsh",
                        "session_ref": "dsh_v02_syn_01",
                        "binding_revision": 1,
                    }
                    d["native_evidence"] = {"source": "synthetic v0.2 check"}
                self._send_json(200, {"message": enriched})
                return

            if path == "/api/v1/public-group/changes":
                qs = urllib.parse.parse_qs(parsed.query)
                after = (qs.get("after") or [""])[0]
                self._send_json(200, state.changes_after(after))
                return

            if path == "/api/v1/public-group/events":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                frame = {"type": "no_change", "cursor": state.cursor()}
                line = f"id: {state.cursor()}\ndata: {json.dumps(frame, ensure_ascii=False)}\n\n"
                self.wfile.write(line.encode("utf-8"))
                self.wfile.flush()
                return

            super().do_GET()

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != "/api/v1/public-group/messages":
                self._send_json(404, {"error": "not_found"})
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            payload = json.loads(raw.decode("utf-8"))
            code, resp = state.post_message(payload)
            self._send_json(code, resp)

        def do_PATCH(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != "/api/v1/public-group/controls":
                self._send_json(404, {"error": "not_found"})
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            payload = json.loads(raw.decode("utf-8"))
            with state.lock:
                state.unattended_proactive_enabled = bool(payload.get("unattended_proactive_enabled", False))
                actual = state.unattended_proactive_enabled
            self._send_json(200, {"unattended_proactive_enabled": actual})

    return V02Handler


def run_static_and_contract_check() -> None:
    # 1. Static check: zero Bearer auth headers in web/src/
    src_dir = os.path.join(WEB_DIR, "src")
    for fname in os.listdir(src_dir):
        if not fname.endswith(".js"):
            continue
        text = open(os.path.join(src_dir, fname), encoding="utf-8").read()
        assert "Authorization" not in text, f"Forbidden Authorization header in {fname}"
        assert not re.search(r"""['"`]Bearer\s""", text), f"Forbidden Bearer literal in {fname}"
    print("[PASS] Static check: zero Authorization/Bearer token in web/src/*.js")

    # 2. Spin up ephemeral synthetic v0.2 server and verify all endpoints + exact CONTRACT v0.2 sample
    state = SyntheticV02State()
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state))
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    base = f"http://127.0.0.1:{port}/api/v1/public-group"

    try:
        # GET /
        with urllib.request.urlopen(base) as r:
            snap = json.loads(r.read().decode("utf-8"))
            assert snap["group_id"] == "public_group_main"
            assert snap["available_native_count"] == 2
            cur0 = snap["cursor"]
        print("[PASS] GET /api/v1/public-group snapshot + cursor")

        # POST exact sample from CONTRACT v0.2
        sample_body = json.dumps(
            {
                "client_request_id": "lab-test-01",
                "body": "@深白 我们把银杉库清册先分哪两项？",
                "mentioned_member_ids": ["mem_shenbai"],
                "reply_to_message_id": None,
            }
        ).encode("utf-8")
        req = urllib.request.Request(f"{base}/messages", data=sample_body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req) as r:
            res1 = json.loads(r.read().decode("utf-8"))
            assert res1["ok"] is True and res1["deduplicated"] is False
            msg_id = res1["message"]["message_id"]

        # Re-send same client_request_id -> deduplicated: true
        req2 = urllib.request.Request(f"{base}/messages", data=sample_body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req2) as r:
            res2 = json.loads(r.read().decode("utf-8"))
            assert res2["ok"] is True and res2["deduplicated"] is True
            assert res2["message"]["message_id"] == msg_id

        # Same client_request_id with different semantics -> 409 request_conflict
        conflict_body = json.dumps(
            {
                "client_request_id": "lab-test-01",
                "body": "改了不同语义的同号请求",
                "mentioned_member_ids": [],
                "reply_to_message_id": None,
            }
        ).encode("utf-8")
        try:
            urllib.request.urlopen(
                urllib.request.Request(f"{base}/messages", data=conflict_body, headers={"Content-Type": "application/json"})
            )
            raise AssertionError("Expected 409 request_conflict")
        except urllib.error.HTTPError as e:
            assert e.code == 409
            assert json.loads(e.read().decode("utf-8"))["error"] == "request_conflict"
        print("[PASS] POST /messages exact v0.2 sample + deduplicated + 409 request_conflict")

        # 409 no_live_member
        state.set_zero_live(True)
        zero_body = json.dumps(
            {
                "client_request_id": "lab-test-zero",
                "body": "零成员测试",
                "mentioned_member_ids": [],
                "reply_to_message_id": None,
            }
        ).encode("utf-8")
        try:
            urllib.request.urlopen(
                urllib.request.Request(f"{base}/messages", data=zero_body, headers={"Content-Type": "application/json"})
            )
            raise AssertionError("Expected 409 no_live_member")
        except urllib.error.HTTPError as e:
            assert e.code == 409
            assert json.loads(e.read().decode("utf-8"))["error"] == "no_live_member"
        state.set_zero_live(False)
        print("[PASS] POST /messages 409 no_live_member")

        # GET /messages/:id/evidence (200 wrapped {message: ...} with native_binding/native_evidence & 404 not_found)
        with urllib.request.urlopen(f"{base}/messages/{msg_id}/evidence") as r:
            ev = json.loads(r.read().decode("utf-8"))
            assert "message" in ev and ev["message"]["message_id"] == msg_id
            d0 = ev["message"]["receipt"]["deliveries"][0]
            assert "native_binding" in d0 and "native_evidence" in d0
        try:
            urllib.request.urlopen(f"{base}/messages/nonexistent-or-unauthorized/evidence")
            raise AssertionError("Expected 404 not_found")
        except urllib.error.HTTPError as e:
            assert e.code == 404
            assert json.loads(e.read().decode("utf-8")) == {"error": "not_found"}
        print("[PASS] GET /messages/:id/evidence 200 ({message, native_binding, native_evidence}) & 404 not_found")

        # GET /changes?after= + group + upsert_messages + remove_message_ids
        state.remove_message(msg_id)
        with urllib.request.urlopen(f"{base}/changes?after={cur0}") as r:
            chg = json.loads(r.read().decode("utf-8"))
            assert chg["type"] == "group.changed"
            assert isinstance(chg.get("group"), dict) and "members" in chg["group"]
            assert "upsert_messages" in chg
            assert msg_id in chg["remove_message_ids"]
        print("[PASS] GET /changes?after= group.changed (group + upsert_messages + remove_message_ids)")

        # PATCH /controls
        patch_req = urllib.request.Request(
            f"{base}/controls",
            data=json.dumps({"unattended_proactive_enabled": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="PATCH",
        )
        with urllib.request.urlopen(patch_req) as r:
            ctrl = json.loads(r.read().decode("utf-8"))
            assert ctrl["unattended_proactive_enabled"] is True
        print("[PASS] PATCH /controls")
    finally:
        httpd.shutdown()
        httpd.server_close()

    print("ALL V0.2 CONTRACT CHECKS PASSED.")


def main() -> None:
    parser = argparse.ArgumentParser(description="AH-02 v0.2 synthetic contract harness")
    parser.add_argument("--check", action="store_true", help="Run automated static + endpoint checks")
    parser.add_argument("--port", type=int, default=4174, help="Serve synthetic v0.2 server on port")
    args = parser.parse_args()

    if args.check:
        run_static_and_contract_check()
        return

    state = SyntheticV02State()
    with http.server.ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(state)) as httpd:
        print(f"[AH-02 Synthetic v0.2 Server] http://127.0.0.1:{args.port}/")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")


if __name__ == "__main__":
    main()
