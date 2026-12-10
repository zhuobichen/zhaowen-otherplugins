"""Minimal OpenAI-compatible endpoint for exercising Paper Suite's API path.

Saves the request body it received to mock-request.json and always answers with
a fixed score, so the plugin's prompt construction and response parsing can be
verified without a real key.
"""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

OUT_DIR = r"E:\CodeProject\Zotero\paper-suite"
REQ_PATH = os.path.join(OUT_DIR, "mock-request.json")


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0") or 0)
        body = self.rfile.read(n).decode("utf-8", "replace")
        try:
            os.makedirs(OUT_DIR, exist_ok=True)
            with open(REQ_PATH, "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "path": self.path,
                    "authorization": self.headers.get("Authorization"),
                    "body": json.loads(body),
                }, ensure_ascii=False, indent=1))
        except Exception as exc:  # noqa: BLE001
            print("could not save request:", exc)

        payload = json.dumps({
            "id": "mock-1",
            "object": "chat.completion",
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": json.dumps({
                        "score": 73,
                        "reason": "同一问题、不同方法，值得引用",
                    }, ensure_ascii=False),
                },
                "finish_reason": "stop",
            }],
        }, ensure_ascii=False).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    print("mock listening on http://127.0.0.1:8931/v1")
    HTTPServer(("127.0.0.1", 8931), Handler).serve_forever()
