"""Front door for the Holo click finder used by TruHub desktop control.

The model runs in mlx-vlm's server on loopback (HOLO_BACKEND) with prefix caching, so a
screenshot it has read once answers later questions about the same screenshot quickly.
This front door is what the tailnet sees:

  GET  /health                 -> {"ok", "model", "busy"}                 (no token)
  GET  /v1/models              -> OpenAI model list
  POST /v1/chat/completions    -> forwarded to the model, one at a time

Every route but /health needs "Authorization: Bearer <token>" matching a line of
HOLO_TOKENS_FILE (one token per person, "name token" per line, so one can be revoked).
A request with "truhub_prefetch": true reads a frame ahead of a click; while the model
is busy it is dropped with 429 instead of queued, so it never delays a real request.
"""

import hmac, json, os, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NAME = os.environ.get("HOLO_MODEL_NAME", "holo-3.1-35b-a3b")
BACKEND = os.environ.get("HOLO_BACKEND", "http://127.0.0.1:8092")
BACKEND_MODEL = os.environ.get("HOLO_BACKEND_MODEL", "mlx-community/Holo-3.1-35B-A3B-4bit")
HOST = os.environ.get("HOLO_HOST", "127.0.0.1")
PORT = int(os.environ.get("HOLO_PORT", "8091"))
TOKENS_FILE = os.environ["HOLO_TOKENS_FILE"]
MAX_BODY = 16 * 1024 * 1024
MAX_TOKENS = 256

lock = threading.Lock()


def tokens():
    found = {}
    with open(TOKENS_FILE) as f:
        for line in f:
            parts = line.split()
            if len(parts) == 2 and not parts[0].startswith("#"):
                found[parts[0]] = parts[1].encode()
    return found


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    who = "-"

    def log_message(self, fmt, *args):
        print(f"{self.who} {fmt % args}", flush=True)

    def send(self, status, payload):
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        given = self.headers.get("Authorization", "").removeprefix("Bearer ").strip().encode()
        for name, token in tokens().items():
            if given and hmac.compare_digest(given, token):
                self.who = name
                return True
        # Drain a refused body so the client reads the 401 instead of a broken pipe.
        length = int(self.headers.get("Content-Length") or 0)
        if 0 < length <= MAX_BODY:
            self.rfile.read(length)
        self.send(401, {"error": {"message": "missing or wrong token"}})
        return False

    def do_GET(self):
        if self.path == "/health":
            return self.send(200, {"ok": True, "model": NAME, "busy": lock.locked()})
        if not self.authorized():
            return
        if self.path == "/v1/models":
            return self.send(200, {"object": "list", "data": [{"id": NAME, "object": "model", "owned_by": "truhub"}]})
        self.send(404, {"error": {"message": "not found"}})

    def do_POST(self):
        if not self.authorized():
            return
        if self.path != "/v1/chat/completions":
            return self.send(404, {"error": {"message": "not found"}})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self.send(413, {"error": {"message": "body too large or empty"}})
        try:
            body = json.loads(self.rfile.read(length))
            messages = body["messages"]
        except Exception:
            return self.send(400, {"error": {"message": "expected an OpenAI chat request"}})
        prefetch = bool(body.get("truhub_prefetch"))
        thinking = bool((body.get("chat_template_kwargs") or {}).get("enable_thinking", False))
        forward = {
            "model": BACKEND_MODEL,
            "messages": messages,
            "temperature": 0,
            "max_tokens": 1 if prefetch else min(int(body.get("max_tokens") or 64), MAX_TOKENS),
            "enable_thinking": thinking,
            "chat_template_kwargs": {"enable_thinking": thinking},
            "stream": False,
        }
        if not lock.acquire(blocking=not prefetch):
            return self.send(429, {"error": {"message": "busy; prefetch dropped"}})
        try:
            started = time.perf_counter()
            request = urllib.request.Request(
                f"{BACKEND}/v1/chat/completions", json.dumps(forward).encode(), {"Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=120) as response:
                result = json.load(response)
            seconds = time.perf_counter() - started
        except urllib.error.HTTPError as error:
            return self.send(502, {"error": {"message": f"model returned {error.code}"}})
        except Exception:
            return self.send(503, {"error": {"message": "model unavailable"}})
        finally:
            lock.release()
        result["model"] = NAME
        result["timings"] = {"seconds": round(seconds, 3)}
        self.send(200, result)


print(f"front door for {BACKEND} on {HOST}:{PORT}", flush=True)
ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
