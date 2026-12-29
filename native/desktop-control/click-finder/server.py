"""Front door for the Holo click finder used by TruHub desktop control.

The model runs in mlx-vlm's server on loopback (HOLO_BACKEND) with prefix caching, so a
screenshot it has read once answers later questions about the same screenshot quickly.
This front door is what the tailnet sees:

  GET  /health                 -> {"ok", "model", "busy"}                 (no token)
  GET  /v1/models              -> OpenAI model list
  POST /v1/chat/completions    -> forwarded to the model, one at a time
  PUT  /v1/frames              -> a JPEG tile of a Mac's screen, kept in memory while its mic is on
  DELETE /v1/frames            -> forgets that Mac's tiles

Every route but /health needs "Authorization: Bearer <token>" matching a line of
HOLO_TOKENS_FILE (one token per person, "name token" per line, so one can be revoked).
A request with "truhub_prefetch": true reads a frame ahead of a click; while the model
is busy it is dropped with 429 instead of queued, so it never delays a real request.

Tiles live only in memory: at most FRAMES_PER_MACHINE per person and machine, gone after
FRAME_IDLE_SECONDS without an upload, never written to disk or logged. A chat request with
"truhub_frame_id" and "truhub_machine_id" asks about one without sending it again; 410 means it
is gone. HOLO_MAX_FPS, if set, is sent as X-Max-Fps to ask Macs to upload less often.

A background keep-alive thread sends a tiny text-only ping when idle so macOS does not
page the model weights out to swap.
"""

import base64, hmac, json, os, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NAME = os.environ.get("HOLO_MODEL_NAME", "holo-3.1-35b-a3b")
BACKEND = os.environ.get("HOLO_BACKEND", "http://127.0.0.1:8092")
BACKEND_MODEL = os.environ.get("HOLO_BACKEND_MODEL", "mlx-community/Holo-3.1-35B-A3B-4bit")
HOST = os.environ.get("HOLO_HOST", "127.0.0.1")
PORT = int(os.environ.get("HOLO_PORT", "8091"))
TOKENS_FILE = os.environ["HOLO_TOKENS_FILE"]
MAX_BODY = 16 * 1024 * 1024
MAX_TOKENS = 256
MAX_FPS = os.environ.get("HOLO_MAX_FPS", "")
KEEPALIVE_SEC = int(os.environ.get("HOLO_KEEPALIVE_SEC", "300"))
FRAMES_PER_MACHINE = 10
FRAME_IDLE_SECONDS = 30
FRAME_HEADERS = ("X-Display-Id", "X-Tile-Id", "X-Frame-Id", "X-Tile-Rect",
                 "X-Frame-Width", "X-Frame-Height", "X-Captured-At")

lock = threading.Lock()
last_model_use = 0.0
# Apart from the model's lock, so uploads never wait for or start inference.
frames_lock = threading.Lock()
machines = {}  # (who, machine id) -> {"seen": monotonic, "frames": [oldest first]}


def expire_frames():
    cutoff = time.monotonic() - FRAME_IDLE_SECONDS
    for key in [key for key, machine in machines.items() if machine["seen"] < cutoff]:
        del machines[key]


def store_frame(key, frame):
    with frames_lock:
        expire_frames()
        machine = machines.setdefault(key, {"frames": []})
        machine["seen"] = time.monotonic()
        frames = machine["frames"]
        frames.append(frame)
        while len(frames) > FRAMES_PER_MACHINE:
            # The newest of each tile stays, so a busy half never pushes out a still one.
            newest = {(f["X-Display-Id"], f["X-Tile-Id"]): f for f in frames}
            old = next((f for f in frames if f is not newest[(f["X-Display-Id"], f["X-Tile-Id"])]), frames[0])
            frames.remove(old)


def find_frame(key, frame_id):
    with frames_lock:
        expire_frames()
        frames = machines.get(key, {}).get("frames", [])
        return next((f["jpeg"] for f in frames if f["X-Frame-Id"] == frame_id), None)


def sweep_frames():
    while True:
        time.sleep(5)
        with frames_lock:
            expire_frames()


def tokens():
    found = {}
    with open(TOKENS_FILE) as f:
        for line in f:
            parts = line.split()
            if len(parts) == 2 and not parts[0].startswith("#"):
                found[parts[0]] = parts[1].encode()
    return found


def ping_backend():
    global last_model_use
    payload = {
        "model": BACKEND_MODEL,
        "messages": [{"role": "user", "content": "ok"}],
        "temperature": 0,
        "max_tokens": 1,
        "enable_thinking": False,
        "chat_template_kwargs": {"enable_thinking": False},
        "stream": False,
    }
    request = urllib.request.Request(
        f"{BACKEND}/v1/chat/completions",
        json.dumps(payload).encode(),
        {"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=90) as response:
        response.read()
    last_model_use = time.monotonic()


def keepalive_loop():
    if KEEPALIVE_SEC <= 0:
        return
    # Wait briefly for mlx_vlm to finish starting, then run one initial warm ping.
    time.sleep(5)
    while True:
        idle = time.monotonic() - last_model_use
        if last_model_use == 0.0 or idle >= KEEPALIVE_SEC:
            if lock.acquire(blocking=False):
                try:
                    t0 = time.perf_counter()
                    ping_backend()
                    print(f"keepalive ok ({time.perf_counter() - t0:.2f}s)", flush=True)
                except Exception as err:
                    print(f"keepalive skipped: {err}", flush=True)
                finally:
                    lock.release()
        time.sleep(min(30, max(5, KEEPALIVE_SEC // 10)))


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    who = "-"

    def log_message(self, fmt, *args):
        print(f"{self.who} {fmt % args}", flush=True)

    def send(self, status, payload, headers={}):
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for name, value in headers.items():
            self.send_header(name, value)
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

    def do_PUT(self):
        if not self.authorized():
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self.close_connection = True
            return self.send(413, {"error": {"message": "body too large or empty"}})
        jpeg = self.rfile.read(length)
        if self.path != "/v1/frames":
            return self.send(404, {"error": {"message": "not found"}})
        machine = self.headers.get("X-Machine-Id")
        frame = {name: self.headers.get(name) for name in FRAME_HEADERS}
        if not machine or not all(frame.values()):
            return self.send(400, {"error": {"message": "missing frame headers"}})
        store_frame((self.who, machine), {**frame, "jpeg": jpeg})
        self.send(200, {"ok": True}, {"X-Max-Fps": MAX_FPS} if MAX_FPS else {})

    def do_DELETE(self):
        if not self.authorized():
            return
        if self.path != "/v1/frames":
            return self.send(404, {"error": {"message": "not found"}})
        with frames_lock:
            machines.pop((self.who, self.headers.get("X-Machine-Id")), None)
        self.send(200, {"ok": True})

    def do_POST(self):
        global last_model_use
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
        if body.get("truhub_frame_id"):
            jpeg = find_frame((self.who, body.get("truhub_machine_id")), body["truhub_frame_id"])
            if jpeg is None:
                return self.send(410, {"error": {"message": "frame is gone; send the image"}})
            image = {"type": "image_url",
                     "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()}}
            try:
                messages[0]["content"].insert(0, image)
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
            last_model_use = time.monotonic()
        except urllib.error.HTTPError as error:
            return self.send(502, {"error": {"message": f"model returned {error.code}"}})
        except Exception:
            return self.send(503, {"error": {"message": "model unavailable"}})
        finally:
            lock.release()
        result["model"] = NAME
        result["timings"] = {"seconds": round(seconds, 3)}
        self.send(200, result)


threading.Thread(target=sweep_frames, daemon=True).start()
threading.Thread(target=keepalive_loop, daemon=True).start()
print(f"front door for {BACKEND} on {HOST}:{PORT} (keepalive={KEEPALIVE_SEC}s)", flush=True)
ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
