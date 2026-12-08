import type { TermuxRunCommandOptions } from "./nativeTermuxBridge";

export const TERMUX_PREFIX = "/data/data/com.termux/files/usr";
export const TERMUX_HOME = "/data/data/com.termux/files/home";
export const TERMUX_BASH_PATH = `${TERMUX_PREFIX}/bin/bash`;
export const TERMUX_PYTHON_PATH = `${TERMUX_PREFIX}/bin/python3`;

export const DEFAULT_TERMUX_BRIDGE_PORT = 47321;
export const DEFAULT_TERMUX_T3_SERVER_PORT = 3773;
export const TERMUX_BRIDGE_PID_FILE = `${TERMUX_HOME}/.t3-termux-bridge.pid`;
export const TERMUX_MANAGED_SERVER_PID_FILE = `${TERMUX_HOME}/.t3-termux-managed-server.pid`;

/**
 * Zero-dependency Python 3 stdlib localhost WebSocket PTY bridge for Termux.
 * Binds strictly to 127.0.0.1, validates a shared token in constant time, and
 * streams interactive PTY sessions over RFC 6455 JSON text frames.
 */
export const TERMUX_PTY_BRIDGE_PYTHON_SCRIPT = String.raw`
import base64
import codecs
import errno
import fcntl
import hashlib
import hmac
import json
import os
import pty
import selectors
import signal
import socket
import struct
import sys
import termios
import time
from urllib.parse import parse_qs, urlparse

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
HOST = "127.0.0.1"
PORT = int(sys.argv[1])
TOKEN = sys.argv[2]
PID_FILE = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else ""
IDLE_TIMEOUT_SECONDS = int(sys.argv[4]) if len(sys.argv) > 4 else 1800


def clamp_int(value, default, minimum, maximum):
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, parsed))


def ws_encode_frame(opcode, payload):
    length = len(payload)
    first_byte = 0x80 | (opcode & 0x0F)
    if length < 126:
        header = struct.pack("!BB", first_byte, length)
    elif length < 65536:
        header = struct.pack("!BBH", first_byte, 126, length)
    else:
        header = struct.pack("!BBQ", first_byte, 127, length)
    return header + payload


def ws_json_frame(obj):
    return ws_encode_frame(0x1, json.dumps(obj, separators=(",", ":")).encode("utf-8"))


def ws_parse_frames(buf):
    frames = []
    offset = 0
    total = len(buf)
    while total - offset >= 2:
        b1 = buf[offset]
        b2 = buf[offset + 1]
        opcode = b1 & 0x0F
        masked = (b2 & 0x80) != 0
        payload_len = b2 & 0x7F
        cursor = offset + 2
        if payload_len == 126:
            if total - cursor < 2:
                break
            payload_len = struct.unpack("!H", buf[cursor : cursor + 2])[0]
            cursor += 2
        elif payload_len == 127:
            if total - cursor < 8:
                break
            payload_len = struct.unpack("!Q", buf[cursor : cursor + 8])[0]
            cursor += 8
        mask_key = b""
        if masked:
            if total - cursor < 4:
                break
            mask_key = buf[cursor : cursor + 4]
            cursor += 4
        if total - cursor < payload_len:
            break
        raw = bytes(buf[cursor : cursor + payload_len])
        cursor += payload_len
        if masked:
            raw = bytes(raw[i] ^ mask_key[i & 3] for i in range(payload_len))
        frames.append((opcode, raw))
        offset = cursor
    if offset > 0:
        del buf[:offset]
    return frames


def set_pty_winsize(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def resolve_shell():
    env_shell = os.environ.get("SHELL")
    if env_shell and os.path.isfile(env_shell):
        return env_shell
    for candidate in (
        "/data/data/com.termux/files/usr/bin/bash",
        "/data/data/com.termux/files/usr/bin/zsh",
        "/bin/bash",
        "/system/bin/sh",
    ):
        if os.path.isfile(candidate):
            return candidate
    return "/system/bin/sh"


def spawn_shell_pty(cols, rows, workdir):
    master_fd, slave_fd = pty.openpty()
    set_pty_winsize(slave_fd, cols, rows)
    shell = resolve_shell()
    target_cwd = workdir if workdir and os.path.isdir(workdir) else os.environ.get("HOME", "/")
    pid = os.fork()
    if pid == 0:
        try:
            os.close(master_fd)
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            try:
                os.chdir(target_cwd)
            except OSError:
                pass
            env = os.environ.copy()
            env["TERM"] = "xterm-256color"
            env["COLORTERM"] = "truecolor"
            env.setdefault("LANG", "en_US.UTF-8")
            env["T3_TERMUX_BRIDGE"] = "1"
            os.execvpe(shell, [shell, "-l"], env)
        except BaseException:
            os._exit(127)
    os.close(slave_fd)
    os.set_blocking(master_fd, False)
    return pid, master_fd


def http_response_bytes(status, body_dict=None, content_type="application/json"):
    body = json.dumps(body_dict).encode("utf-8") if body_dict is not None else b""
    headers = (
        f"HTTP/1.1 {status}\r\n"
        f"Content-Type: {content_type}\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n\r\n"
    ).encode("ascii")
    return headers + body


class BridgeServer:
    def __init__(self):
        self.selector = selectors.DefaultSelector()
        self.stopping = False
        self.last_activity = time.monotonic()
        self.http_clients = {}
        self.ws_sessions = {}
        self.pty_to_session = {}

    def touch(self):
        self.last_activity = time.monotonic()

    def queue_send(self, conn, session, data):
        session["out_buf"].extend(data)
        self.update_ws_events(conn, session)

    def update_ws_events(self, conn, session):
        events = selectors.EVENT_READ
        if session["out_buf"]:
            events |= selectors.EVENT_WRITE
        try:
            self.selector.modify(conn, events, ("ws", conn))
        except KeyError:
            pass

    def close_http_client(self, conn):
        self.http_clients.pop(conn, None)
        try:
            self.selector.unregister(conn)
        except Exception:
            pass
        try:
            conn.close()
        except OSError:
            pass

    def close_ws_session(self, conn, send_exit=False):
        session = self.ws_sessions.pop(conn, None)
        if session is None:
            return
        master_fd = session["master_fd"]
        pid = session["pid"]
        self.pty_to_session.pop(master_fd, None)
        try:
            self.selector.unregister(master_fd)
        except Exception:
            pass
        try:
            os.close(master_fd)
        except OSError:
            pass

        exit_code = session["exit_code"]
        if exit_code is None:
            try:
                waited_pid, wait_status = os.waitpid(pid, os.WNOHANG)
                if waited_pid == pid:
                    exit_code = os.waitstatus_to_exitcode(wait_status)
            except ChildProcessError:
                pass

        if send_exit:
            tail = session["decoder"].decode(b"", final=True)
            frames = bytearray()
            if tail:
                frames.extend(ws_json_frame({"type": "output", "data": tail}))
            frames.extend(ws_json_frame({"type": "exit", "code": exit_code}))
            frames.extend(ws_encode_frame(0x8, b""))
            try:
                conn.setblocking(True)
                conn.settimeout(1.0)
                if session["out_buf"]:
                    conn.sendall(bytes(session["out_buf"]))
                conn.sendall(bytes(frames))
            except OSError:
                pass

        if exit_code is None:
            try:
                os.killpg(pid, signal.SIGHUP)
            except OSError:
                pass
            try:
                os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                pass

        try:
            self.selector.unregister(conn)
        except Exception:
            pass
        try:
            conn.close()
        except OSError:
            pass
        self.touch()

    def handle_http_read(self, conn):
        state = self.http_clients.get(conn)
        if state is None:
            return
        try:
            chunk = conn.recv(4096)
        except BlockingIOError:
            return
        except OSError:
            self.close_http_client(conn)
            return
        if not chunk:
            self.close_http_client(conn)
            return
        state["in_buf"].extend(chunk)
        if b"\r\n\r\n" not in state["in_buf"]:
            if len(state["in_buf"]) > 16384:
                self.close_http_client(conn)
            return

        head_bytes, rest = bytes(state["in_buf"]).split(b"\r\n\r\n", 1)
        lines = head_bytes.decode("latin-1", "replace").split("\r\n")
        parts = lines[0].split(" ") if lines else []
        if len(parts) < 2:
            self.close_http_client(conn)
            return
        _, target = parts[0], parts[1]
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        parsed = urlparse(target)
        query = parse_qs(parsed.query)
        provided_token = query.get("token", [""])[0]
        if not hmac.compare_digest(provided_token, TOKEN):
            self.send_http_and_close(conn, "403 Forbidden", {"ok": False, "error": "invalid_token"})
            return

        self.touch()
        if parsed.path == "/health":
            self.send_http_and_close(
                conn,
                "200 OK",
                {
                    "ok": True,
                    "pid": os.getpid(),
                    "version": 1,
                    "sessions": len(self.ws_sessions),
                },
            )
            return

        if parsed.path == "/shutdown":
            self.send_http_and_close(conn, "200 OK", {"ok": True, "stopping": True})
            self.stopping = True
            return

        if parsed.path == "/ws":
            ws_key = headers.get("sec-websocket-key")
            if not ws_key or headers.get("upgrade", "").lower() != "websocket":
                self.send_http_and_close(
                    conn, "400 Bad Request", {"ok": False, "error": "upgrade_required"}
                )
                return
            accept = base64.b64encode(hashlib.sha1((ws_key + WS_GUID).encode("ascii")).digest()).decode(
                "ascii"
            )
            handshake = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            ).encode("ascii")

            cols = clamp_int(query.get("cols", ["80"])[0], 80, 10, 400)
            rows = clamp_int(query.get("rows", ["24"])[0], 24, 4, 200)
            workdir = query.get("cwd", [""])[0]
            pid, master_fd = spawn_shell_pty(cols, rows, workdir)

            self.http_clients.pop(conn, None)
            session = {
                "conn": conn,
                "pid": pid,
                "master_fd": master_fd,
                "cols": cols,
                "rows": rows,
                "in_buf": bytearray(rest),
                "out_buf": bytearray(handshake + ws_json_frame({"type": "ready", "pid": pid, "cols": cols, "rows": rows})),
                "decoder": codecs.getincrementaldecoder("utf-8")("replace"),
                "exit_code": None,
            }
            self.ws_sessions[conn] = session
            self.pty_to_session[master_fd] = session
            self.selector.modify(conn, selectors.EVENT_READ | selectors.EVENT_WRITE, ("ws", conn))
            self.selector.register(master_fd, selectors.EVENT_READ, ("pty", master_fd))
            return

        self.send_http_and_close(conn, "404 Not Found", {"ok": False, "error": "not_found"})

    def send_http_and_close(self, conn, status, body):
        try:
            conn.setblocking(True)
            conn.settimeout(1.0)
            conn.sendall(http_response_bytes(status, body))
        except OSError:
            pass
        self.close_http_client(conn)

    def handle_ws_event(self, conn, mask):
        session = self.ws_sessions.get(conn)
        if session is None:
            return
        if mask & selectors.EVENT_WRITE and session["out_buf"]:
            try:
                written = conn.send(session["out_buf"])
                if written == 0:
                    self.close_ws_session(conn)
                    return
                del session["out_buf"][:written]
                self.update_ws_events(conn, session)
            except BlockingIOError:
                pass
            except OSError:
                self.close_ws_session(conn)
                return

        if mask & selectors.EVENT_READ:
            try:
                data = conn.recv(16384)
            except BlockingIOError:
                return
            except OSError:
                self.close_ws_session(conn)
                return
            if not data:
                self.close_ws_session(conn)
                return
            self.touch()
            session["in_buf"].extend(data)
            for opcode, payload in ws_parse_frames(session["in_buf"]):
                if opcode == 0x8:
                    self.close_ws_session(conn)
                    return
                if opcode == 0x9:
                    self.queue_send(conn, session, ws_encode_frame(0xA, payload))
                    continue
                if opcode != 0x1:
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8", "replace"))
                except ValueError:
                    continue
                msg_type = msg.get("type")
                if msg_type == "input":
                    raw_input = msg.get("data")
                    if isinstance(raw_input, str) and raw_input:
                        try:
                            os.write(session["master_fd"], raw_input.encode("utf-8"))
                        except OSError:
                            self.close_ws_session(conn, send_exit=True)
                            return
                elif msg_type == "resize":
                    next_cols = clamp_int(msg.get("cols"), session["cols"], 10, 400)
                    next_rows = clamp_int(msg.get("rows"), session["rows"], 4, 200)
                    if next_cols != session["cols"] or next_rows != session["rows"]:
                        session["cols"] = next_cols
                        session["rows"] = next_rows
                        set_pty_winsize(session["master_fd"], next_cols, next_rows)
                        try:
                            os.killpg(session["pid"], signal.SIGWINCH)
                        except OSError:
                            pass
                elif msg_type == "ping":
                    self.queue_send(conn, session, ws_json_frame({"type": "pong"}))

    def handle_pty_read(self, master_fd):
        session = self.pty_to_session.get(master_fd)
        if session is None:
            return
        try:
            chunk = os.read(master_fd, 16384)
        except OSError as err:
            if err.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                return
            chunk = b""
        if not chunk:
            self.close_ws_session(session["conn"], send_exit=True)
            return
        self.touch()
        text = session["decoder"].decode(chunk, final=False)
        if text:
            self.queue_send(session["conn"], session, ws_json_frame({"type": "output", "data": text}))

    def reap_exited_shells(self):
        for conn, session in list(self.ws_sessions.items()):
            try:
                waited_pid, wait_status = os.waitpid(session["pid"], os.WNOHANG)
                if waited_pid == session["pid"]:
                    session["exit_code"] = os.waitstatus_to_exitcode(wait_status)
                    # Drain any remaining PTY bytes before sending exit.
                    while True:
                        try:
                            chunk = os.read(session["master_fd"], 16384)
                        except OSError:
                            break
                        if not chunk:
                            break
                        text = session["decoder"].decode(chunk, final=False)
                        if text:
                            self.queue_send(conn, session, ws_json_frame({"type": "output", "data": text}))
                    self.close_ws_session(conn, send_exit=True)
            except ChildProcessError:
                self.close_ws_session(conn, send_exit=True)

    def run(self):
        if PID_FILE:
            try:
                with open(PID_FILE, "w", encoding="utf-8") as fh:
                    fh.write(str(os.getpid()))
            except OSError:
                pass

        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((HOST, PORT))
        server.listen(16)
        server.setblocking(False)
        self.selector.register(server, selectors.EVENT_READ, ("accept", server))

        def handle_signal(_signum, _frame):
            self.stopping = True

        signal.signal(signal.SIGTERM, handle_signal)
        signal.signal(signal.SIGINT, handle_signal)

        try:
            while not self.stopping:
                events = self.selector.select(timeout=0.25)
                for key, mask in events:
                    kind, obj = key.data
                    if kind == "accept":
                        try:
                            conn, _ = server.accept()
                            conn.setblocking(False)
                            self.http_clients[conn] = {"in_buf": bytearray(), "opened_at": time.monotonic()}
                            self.selector.register(conn, selectors.EVENT_READ, ("http", conn))
                        except OSError:
                            pass
                    elif kind == "http":
                        self.handle_http_read(obj)
                    elif kind == "ws":
                        self.handle_ws_event(obj, mask)
                    elif kind == "pty":
                        self.handle_pty_read(obj)

                self.reap_exited_shells()
                now = time.monotonic()
                for conn, state in list(self.http_clients.items()):
                    if now - state["opened_at"] > 5.0:
                        self.close_http_client(conn)
                if not self.ws_sessions and not self.http_clients and (now - self.last_activity > IDLE_TIMEOUT_SECONDS):
                    break
        finally:
            for conn in list(self.ws_sessions.keys()):
                self.close_ws_session(conn, send_exit=False)
            for conn in list(self.http_clients.keys()):
                self.close_http_client(conn)
            self.selector.close()
            server.close()
            if PID_FILE:
                try:
                    os.remove(PID_FILE)
                except OSError:
                    pass


if __name__ == "__main__":
    BridgeServer().run()
`.trim();

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

export function buildTermuxBridgeLaunchCommand(options: {
  readonly port: number;
  readonly token: string;
  readonly workdir?: string;
  readonly idleTimeoutSeconds?: number;
}): TermuxRunCommandOptions {
  const workdir = options.workdir?.trim() || TERMUX_HOME;
  const idleTimeoutSeconds = options.idleTimeoutSeconds ?? 1800;
  const pidFile = `${TERMUX_HOME}/.t3-termux-bridge.pid`;
  const scriptFile = `${TERMUX_HOME}/.t3-termux-bridge.py`;

  // Write the bridge script atomically inside Termux, terminate any prior bridge instance, and exec python3.
  const launchScript = [
    `PID_FILE=${shellSingleQuote(pidFile)}`,
    `SCRIPT_FILE=${shellSingleQuote(scriptFile)}`,
    'if [ -f "$PID_FILE" ]; then old_pid="$(cat "$PID_FILE" 2>/dev/null || true)"; if [ -n "$old_pid" ]; then kill "$old_pid" 2>/dev/null || true; fi; fi',
    "cat <<'__T3_TERMUX_BRIDGE_EOF__' > \"$SCRIPT_FILE\"",
    TERMUX_PTY_BRIDGE_PYTHON_SCRIPT,
    "__T3_TERMUX_BRIDGE_EOF__",
    `exec ${shellSingleQuote(TERMUX_PYTHON_PATH)} -u "$SCRIPT_FILE" ${String(options.port)} ${shellSingleQuote(options.token)} "$PID_FILE" ${String(idleTimeoutSeconds)}`,
  ].join("\n");

  return {
    commandPath: TERMUX_BASH_PATH,
    arguments: ["-lc", launchScript],
    workdir,
    background: true,
    waitForResult: false,
  };
}

function buildTermuxT3CliRunnerSnippet(): string {
  return [
    `export PATH="$HOME/.local/bin:${TERMUX_PREFIX}/bin:$PATH"`,
    "run_t3() {",
    "  if command -v t3 >/dev/null 2>&1; then",
    '    exec t3 "$@"',
    '  elif [ -x "$HOME/.local/bin/t3" ]; then',
    '    exec "$HOME/.local/bin/t3" "$@"',
    '  elif [ -f "$HOME/t3code/apps/server/src/bin.ts" ]; then',
    '    cd "$HOME/t3code" && exec node apps/server/src/bin.ts "$@"',
    "  else",
    '    echo "t3 CLI not found in Termux" >&2',
    "    exit 127",
    "  fi",
    "}",
  ].join("\n");
}

export function buildTermuxT3ServerLaunchCommand(options?: {
  readonly port?: number;
  readonly workdir?: string;
}): TermuxRunCommandOptions {
  const port = options?.port ?? DEFAULT_TERMUX_T3_SERVER_PORT;
  const workdir = options?.workdir?.trim() || TERMUX_HOME;
  const command = [
    buildTermuxT3CliRunnerSnippet(),
    `PID_FILE=${shellSingleQuote(TERMUX_MANAGED_SERVER_PID_FILE)}`,
    'if [ -f "$PID_FILE" ]; then old_pid="$(cat "$PID_FILE" 2>/dev/null || true)"; if [[ "$old_pid" =~ ^[0-9]+$ ]] && kill -0 "$old_pid" 2>/dev/null; then exit 0; fi; fi',
    'echo $$ > "$PID_FILE"',
    `run_t3 serve --host 127.0.0.1 --port ${String(port)}`,
  ].join("\n");

  return {
    commandPath: TERMUX_BASH_PATH,
    arguments: ["-c", command],
    workdir,
    background: true,
    waitForResult: false,
  };
}

export function buildTermuxT3ServerStopCommand(options?: {
  readonly workdir?: string;
}): TermuxRunCommandOptions {
  const workdir = options?.workdir?.trim() || TERMUX_HOME;
  const command = [
    "stop_pid_file() {",
    '  local file="$1"',
    '  if [ ! -f "$file" ]; then return 0; fi',
    '  local pid',
    '  pid="$(cat "$file" 2>/dev/null || true)"',
    '  rm -f "$file"',
    '  if [[ ! "$pid" =~ ^[0-9]+$ ]]; then return 0; fi',
    '  if ! kill -0 "$pid" 2>/dev/null; then return 0; fi',
    '  kill -TERM "$pid" 2>/dev/null || true',
    "  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do",
    '    if ! kill -0 "$pid" 2>/dev/null; then return 0; fi',
    "    sleep 0.2",
    "  done",
    '  kill -KILL "$pid" 2>/dev/null || true',
    "}",
    `stop_pid_file ${shellSingleQuote(TERMUX_MANAGED_SERVER_PID_FILE)}`,
    `stop_pid_file ${shellSingleQuote(TERMUX_BRIDGE_PID_FILE)}`,
  ].join("\n");

  return {
    commandPath: TERMUX_BASH_PATH,
    arguments: ["-c", command],
    workdir,
    background: true,
    waitForResult: false,
  };
}

export function buildTermuxT3PairingCommand(options?: {
  readonly origin?: string;
  readonly label?: string;
  readonly workdir?: string;
  readonly timeoutMs?: number;
}): TermuxRunCommandOptions {
  const origin = options?.origin?.trim() || `http://127.0.0.1:${DEFAULT_TERMUX_T3_SERVER_PORT}`;
  const label = options?.label?.trim() || "Android (Termux)";
  const workdir = options?.workdir?.trim() || TERMUX_HOME;
  const command = [
    buildTermuxT3CliRunnerSnippet(),
    `run_t3 auth pairing create --base-url ${shellSingleQuote(origin)} --label ${shellSingleQuote(label)} --json`,
  ].join("\n");

  return {
    commandPath: TERMUX_BASH_PATH,
    arguments: ["-c", command],
    workdir,
    background: true,
    waitForResult: true,
    timeoutMs: options?.timeoutMs ?? 20_000,
  };
}
