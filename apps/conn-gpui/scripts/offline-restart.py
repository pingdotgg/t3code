#!/usr/bin/env python3
"""Verify cached threads, offline restart and reconnect in a real GPUI window.

Pass the automation-enabled conn-app binary and the conn-server binary. Run on
nick-vm. All server, app and project data are created in a private temp directory.
"""
import argparse
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

from e2e import AutomationClient


def until(check, description):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    raise RuntimeError(f"Timed out waiting for {description}")


@contextmanager
def running(args, env, directory, log):
    with (directory / log).open("a") as output:
        proc = subprocess.Popen(args, cwd=directory, env=env, stdout=output, stderr=output)
        try:
            yield proc
        finally:
            proc.terminate()
            try:
                proc.wait(5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


@contextmanager
def gui_lock():
    lock = Path("/tmp/vm-gui.lock")
    while True:
        try:
            lock.mkdir()
            break
        except FileExistsError:
            time.sleep(20)
    try:
        yield
    finally:
        lock.rmdir()


def seed(directory, env, server):
    stage = directory / "fixture"
    subprocess.run([sys.executable, Path(__file__).with_name("seed-parity.py"),
                    "--dev-dir", stage], check=True, env=env)
    engine = directory / "state" / "engine.sqlite"
    with running(server, env, directory, "server.log"):
        def ready():
            if not engine.exists():
                return False
            with sqlite3.connect(engine) as db:
                return db.execute("SELECT 1 FROM sqlite_master WHERE name='entities'").fetchone()
        until(ready, "server schema")
    # Use the running binary's schema. The seeder's empty receipts table differs between versions.
    with sqlite3.connect(engine) as db:
        db.execute("ATTACH ? AS seed", (str(stage / "userdata" / "engine.sqlite"),))
        for table in ("projects", "threads", "entities", "turn_item_positions", "meta"):
            columns = [c[1] for c in db.execute(f"PRAGMA seed.table_info({table})")]
            fields = ", ".join(columns)
            db.execute(f"INSERT OR REPLACE INTO main.{table} ({fields}) SELECT {fields} FROM seed.{table}")


def prove(app, server_bin, directory, outline=False):
    home = directory / "home"
    home.mkdir()
    config = directory / "config"
    automation = directory / "automation-port"
    token = directory / "bearer"
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = str(sock.getsockname()[1])
    url = f"http://127.0.0.1:{port}/"
    env = dict(os.environ, HOME=str(home), CONN_GPUI_SERVER=url, CONN_GPUI_CONFIG_DIR=str(config),
               CONN_GPUI_ORBIT_SYNC="0", CONN_GPUI_PERF_LOG="1", CONN_GPUI_AUTOMATION=str(automation),
               CONN_GPUI_DISABLE_CONTROL_SOCKET="1", CONN_GPUI_TOKEN_FILE=str(token))
    state = directory / "state"
    server = [server_bin, "serve", "--host", "127.0.0.1", "--port", port, "--state-dir",
              state, "--sdk-host", "/usr/bin/false", "--no-browser"]
    seed(directory, env, server)
    with token.open("wb") as out:
        subprocess.run([server_bin, "auth", "session", "issue", "--state-dir", state,
                        "--token-only"], env=env, stdout=out, check=True)

    def start_app(stack):
        stack.enter_context(gui_lock())
        automation.unlink(missing_ok=True)
        proc = stack.enter_context(running([app], env, directory, "gpui.log"))
        def listening():
            if proc.poll() is not None:
                raise RuntimeError(f"GPUI exited with {proc.returncode}. See {directory/'gpui.log'}")
            return automation.exists() and automation.read_text().strip()
        until(listening, "GPUI automation")
        client = AutomationClient(int(automation.read_text()))
        stack.callback(client.close)
        return client

    pinned = "thread-parity-pinned"
    pinned_messages = {
        f"ti-{pinned}-u1": "Parity prompt for Pinned parity reference thread.",
        f"ti-{pinned}-a1": f"Seeded parity response for `{pinned}`.",
    }
    database = config / "threads.sqlite3"
    outline_thread = "thread-parity-sub-1"
    if outline:
        append_turns(state / "engine.sqlite", outline_thread, 2, 701)

    def cached():
        if not database.is_file():
            return False
        with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as db:
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not {"rows", "shells"} <= tables:
                return False
            shell = db.execute("SELECT body FROM shells WHERE env=?", (url,)).fetchone()
            rows = db.execute("SELECT id, body FROM rows WHERE env=? AND thread=? "
                              "AND kind='turnItems' ORDER BY ord", (url, pinned))
            bodies = {key: json.loads(body)["text"] for key, body in rows}
            return (shell and any(t["id"] == pinned for t in json.loads(shell[0])["threads"])
                    and bodies == pinned_messages)

    with ExitStack() as online:
        online.enter_context(running(server, env, directory, "server.log"))
        client = start_app(online)
        first = wait_for_dump(client, lambda d: d["timeline"] and d["timeline"]["synchronized"]
                              and d["timeline"]["messageIds"], "the initial online conversation")
        assert first["selected"] != pinned
        until(cached, "saved sidebar and unopened pinned messages")
        if outline:
            prove_outline(client, outline_thread)
        print(f"Online: {len(first['threads'])} threads, including two cached messages "
              f"from unopened {pinned}.", flush=True)

    def titles(data):
        return {t["id"]: t["title"] for t in data["threads"]}

    def shows_pinned(data, synchronized):
        timeline = data["timeline"]
        return (data["selected"] == pinned and timeline
                and timeline["synchronized"] == synchronized
                and timeline["messageIds"] == list(pinned_messages))

    with ExitStack() as offline:
        client = start_app(offline)
        wait_for_dump(client, lambda d: titles(d) == titles(first), "the offline sidebar")
        client.call({"cmd": "select", "id": first["selected"]})
        wait_for_dump(client, lambda d: d["selected"] == first["selected"] and d["timeline"]
                      and not d["timeline"]["synchronized"]
                      and d["timeline"]["messageIds"] == first["timeline"]["messageIds"],
                      "the previously opened conversation from disk")
        client.call({"cmd": "select", "id": pinned})
        opened = wait_for_dump(client, lambda d: shows_pinned(d, False),
                               "the unopened pinned conversation from disk")
        assert opened["chatMetrics"]["totalEntries"] == len(pinned_messages)
        client.call({"cmd": "screenshot", "path": str(directory / "offline-pinned.png")})
        print("Offline: the sidebar, previously opened thread and unopened pinned thread "
              "loaded from disk.", flush=True)

        title = "Offline reconnect proof"
        assert title not in opened["projects"]
        project = directory / "reconnect-project"
        project.mkdir()
        subprocess.run([server_bin, "project", "add", project, "--state-dir", state,
                        "--title", title], check=True, env=env)
        offline.enter_context(running(server, env, directory, "server.log"))
        wait_for_dump(client, lambda d: title in d["projects"] and shows_pinned(d, True),
                      "the new server project and synchronized pinned conversation")
        print(f"Reconnected: {pinned} stayed selected with its messages. "
              f"The sidebar received the new project '{title}'.", flush=True)


def wait_for_dump(client, condition, description):
    def check():
        data = client.call({"cmd": "dump"})
        return data if condition(data) else None
    return until(check, description)


def append_turns(engine, child, start, end):
    with sqlite3.connect(engine) as db:
        for n in range(start, end + 1):
            for offset, role in enumerate(("u", "a")):
                ordinal = 2 * n - 1 + offset
                for kind, prefix in (("messages", "msg"), ("turnItems", "ti")):
                    base = f"{prefix}-{child}-{role}"
                    body = json.loads(db.execute(
                        "SELECT body FROM entities WHERE thread_id=? AND kind=? AND id=?",
                        (child, kind, base + "1")).fetchone()[0])
                    eid = base + str(n)
                    body.update(id=eid, text=f"Outline {role} {n}")
                    if kind == "turnItems":
                        body.update(ordinal=ordinal, messageId=f"msg-{child}-{role}{n}")
                        db.execute("INSERT INTO turn_item_positions VALUES (?,?,?)",
                                   (child, eid, ordinal))
                    db.execute("INSERT INTO entities(thread_id,kind,id,first_seq,seq,ordinal,body) "
                               "VALUES (?,?,?,1,1,?,?)",
                               (child, kind, eid, ordinal if kind == "turnItems" else None,
                                json.dumps(body)))


def prove_outline(client, thread):
    client.call({"cmd": "select", "id": thread})
    initial = wait_for_dump(client, lambda d: d["selected"] == thread and d["timeline"]
                            and d["timeline"]["synchronized"] and d["chatMetrics"]["tocTurns"] == 701,
                            "the selected thread's 701-prompt server outline")
    earliest = f"ti-{thread}-u1"
    assert earliest not in initial["timeline"]["messageIds"]
    for turn in (1, 2):
        client.call({"cmd": "toc-jump", "turn": turn})
        expected = f"ti-{thread}-u{turn}"
        def anchored(data):
            metrics = data["chatMetrics"]
            return (metrics["topPrompt"] == expected and metrics["anchorPrompt"] == expected
                    and metrics["activeTocTurn"] == turn and not metrics["followingTail"])
        wait_for_dump(client, anchored, f"server outline jump to turn {turn}")
    client.call({"cmd": "scroll-latest"})
    wait_for_dump(client, lambda d: d["chatMetrics"]["followingTail"]
                  and d["chatMetrics"]["anchorPrompt"] is None
                  and d["timeline"]["messageIds"][-1:] == [f"ti-{thread}-a701"],
                  "return from the outline to the latest messages")
    print("Outline: jumped to the first two turns of a 701-prompt conversation and returned "
          "to the latest message.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("server", type=Path)
    parser.add_argument("--outline", action="store_true",
                        help="also check whole-thread prompt navigation while connected")
    args = parser.parse_args()
    directory = Path(tempfile.mkdtemp(prefix="gpui-offline-release-", dir="/tmp"))
    print(f"Proof directory: {directory}", flush=True)
    prove(args.app.resolve(), args.server.resolve(), directory, args.outline)
