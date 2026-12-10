"""Mock endpoints for exercising Paper Suite's two scoring backends.

  POST /v1/systemone          -> Jev Score primitive (type=score, probabilities)
  POST /v1/chat/completions   -> OpenAI-compatible chat completion

Every request body is written to mock-request.json so the prompt construction and
the response parser can be checked without spending real tokens.

    python tools/mock_api.py
    # then point the plugin at http://127.0.0.1:8931/v1
"""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

OUT_DIR = r"E:\CodeProject\Zotero\paper-suite"
REQ_PATH = os.path.join(OUT_DIR, "mock-request.json")

# A plausible five-level distribution for the generic rubric.
JEV_PROBS = {"0": 0.02, "1": 0.05, "2": 0.18, "3": 0.55, "4": 0.20}
JEV_SCORE = sum(int(k) * v for k, v in JEV_PROBS.items())   # 2.86
JEV_CONF = 0.55


def save(path: str, auth, body) -> None:
    try:
        os.makedirs(OUT_DIR, exist_ok=True)
        with open(REQ_PATH, "w", encoding="utf-8") as f:
            json.dump({"path": path, "authorization": auth, "body": body},
                      f, ensure_ascii=False, indent=1)
    except Exception as exc:  # noqa: BLE001
        print("could not save request:", exc)


class Handler(BaseHTTPRequestHandler):
    def _json(self, obj):
        payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(n).decode("utf-8", "replace")
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            body = {"_unparsed": raw[:2000]}
        save(self.path, self.headers.get("Authorization"), body)

        if self.path.rstrip("/").endswith("/systemone"):
            return self._json({
                "model": "typesafe/jev-mock",
                "answers": {
                    "relevance": {
                        "type": "score",
                        "score": JEV_SCORE,
                        "confidence": JEV_CONF,
                        "probabilities": JEV_PROBS,
                        "legend": {
                            "0": "无关", "1": "边缘", "2": "一般", "3": "重要", "4": "核心",
                        },
                    },
                },
                "usage": {"input_tokens": 1234, "cost": 0.0001},
            })

        return self._json({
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
        })

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    print("mock listening on http://127.0.0.1:8931/v1")
    print(f"  /v1/systemone          jev score={JEV_SCORE:.2f} conf={JEV_CONF}")
    print("  /v1/chat/completions   direct score=73")
    HTTPServer(("127.0.0.1", 8931), Handler).serve_forever()
