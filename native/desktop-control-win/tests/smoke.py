"""Drives t3-desktop-control.exe on a real Windows desktop the way the server does.

    python tests/smoke.py target/release/t3-desktop-control.exe

Needs Pillow. Every reply has a timeout, so a hung helper fails the run instead of stalling it.
"""

import base64
import ctypes
import io
import json
import queue
import subprocess
import sys
import threading
import time
from ctypes import wintypes

from PIL import Image

REPLY_SECONDS = 20
MAX_EDGE = 1568

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD), ("wParamH", wintypes.WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTUNION)]


def send_inputs(*inputs):
    array = (INPUT * len(inputs))(*inputs)
    sent = user32.SendInput(len(inputs), array, ctypes.sizeof(INPUT))
    assert sent == len(inputs), f"SendInput sent {sent} of {len(inputs)}"


# How the helper marks its own input (state.rs), which its hooks leave alone.
TAG = 0x54444357


def key(vk, up=False, extra=0):
    return INPUT(type=1, u=_INPUTUNION(ki=KEYBDINPUT(wVk=vk, dwFlags=2 if up else 0, dwExtraInfo=extra)))


def nudge_mouse(dx, dy):
    """A relative move, as a person's mouse sends it (untagged)."""
    return INPUT(type=0, u=_INPUTUNION(mi=MOUSEINPUT(dx=dx, dy=dy, dwFlags=0x0001)))


TANDEM_WINDOWS = '''
import tkinter as tk
root = tk.Tk()
root.title("Notes")
root.geometry("400x400+100+200")
tk.Text(root).pack()
top = tk.Toplevel(root)
top.title("Tandem")
top.geometry("300x100+600+150")
top.attributes("-topmost", True)
tk.Entry(top).pack(fill="both", expand=True)
root.after(1000, lambda: print("ready", flush=True))
root.mainloop()
'''


class Helper:
    def __init__(self, exe):
        self.proc = subprocess.Popen(
            [exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1
        )
        self.replies = queue.Queue()
        self.events = queue.Queue()
        self.next_id = 1
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            value = json.loads(line)
            (self.replies if "id" in value else self.events).put(value)
        self.replies.put(None)

    def send(self, op, **params):
        request_id = self.next_id
        self.next_id += 1
        self.proc.stdin.write(json.dumps({"id": request_id, "op": op, **params}) + "\n")
        self.proc.stdin.flush()
        return request_id

    def reply(self, request_id, seconds=REPLY_SECONDS):
        try:
            value = self.replies.get(timeout=seconds)
        except queue.Empty:
            raise AssertionError(f"no reply to request {request_id} within {seconds}s")
        assert value is not None, "helper exited"
        assert value["id"] == request_id, f"out of order: {value}"
        return value

    def call(self, op, **params):
        value = self.reply(self.send(op, **params))
        assert value["ok"], f"{op} failed: {value}"
        return value


def image_size(display):
    scale = min(1, MAX_EDGE / max(display["width"], display["height"]))
    return round(display["width"] * scale), round(display["height"] * scale)


def check(name, condition, detail=""):
    print(("PASS " if condition else "FAIL ") + name + (f": {detail}" if detail else ""), flush=True)
    if not condition:
        check.failed += 1


check.failed = 0


def main(exe):
    helper = Helper(exe)

    info = helper.call("info")
    displays = info["displays"]
    print("info:", json.dumps({k: v for k, v in info.items() if k != "ink"}))
    check("info lists a display, main first", len(displays) >= 1 and displays[0]["main"])
    check("info has every field the server reads", all(k in info for k in ["front", "pointer", "accessibility", "screenRecording", "ink"]))

    main_display = displays[0]
    width, height = image_size(main_display)
    shot = helper.call("capture", display=main_display["id"], width=width, height=height, jpeg=True)
    image = Image.open(io.BytesIO(base64.b64decode(shot["data"])))
    check("capture is a JPEG", image.format == "JPEG", image.format)
    check("capture is the requested size", image.size == (width, height), f"{image.size} vs {(width, height)}")
    extrema = image.convert("L").getextrema()
    check("capture is not blank", extrema[0] != extrema[1], f"luma range {extrema}")
    image.save("capture.jpg")

    crop = helper.call(
        "capture", display=main_display["id"], width=400, height=300, jpeg=True,
        rect={"x": 10, "y": 10, "width": 800, "height": 600},
    )
    check("capture of a rect is the requested size", Image.open(io.BytesIO(base64.b64decode(crop["data"]))).size == (400, 300))

    for x, y in [(100, 100), (main_display["width"] - 5, main_display["height"] - 5), (321, 207)]:
        act = helper.call("act", steps=[{"kind": "move", "at": {"x": x + 0.5, "y": y + 0.5}, "preset": "fast"}], generation=0)
        point = wintypes.POINT()
        user32.GetCursorPos(ctypes.byref(point))
        check(f"move to {x},{y} lands exactly", (point.x, point.y) == (x, y) and act["results"][0]["status"] == "done", f"{(point.x, point.y)} {act}")
        pointer = helper.call("info")["pointer"]
        check(f"info reads the pointer back at {x},{y}", (round(pointer["x"]), round(pointer["y"])) == (x, y), str(pointer))

    act = helper.call("act", steps=[{"kind": "move", "at": {"x": 600, "y": 400}}, {"kind": "move", "at": {"x": 200, "y": 300}, "preset": "deliberate"}], generation=0)
    check("glides finish", [r["status"] for r in act["results"]] == ["done", "done"] and "postedAt" in act, str(act))

    opened = helper.call("act", steps=[{"kind": "open", "app": "notepad"}, {"kind": "wait", "seconds": 2}], generation=0)
    front = helper.call("info")["front"]
    check("open starts notepad and it is in front", opened["results"][0]["status"] == "done" and front and "notepad" in front["name"].lower(), f"{opened} {front}")
    rect = wintypes.RECT()
    user32.GetWindowRect(user32.GetForegroundWindow(), ctypes.byref(rect))
    inside = {"x": (rect.left + rect.right) // 2, "y": (rect.top + rect.bottom) // 2}
    typed = helper.call(
        "act",
        steps=[
            {"kind": "type", "text": "Tandem on Windows\n"},
            {"kind": "press", "keyCode": 0, "flags": 0x100000},  # cmd+a, Control+A here
            {"kind": "scroll", "at": None, "dx": 0, "dy": -3},
            {"kind": "click", "at": inside, "button": "left", "count": 2},
        ],
        generation=0,
    )
    check("type, press, scroll and click run", [r["status"] for r in typed["results"]] == ["done"] * 4, str(typed))
    subprocess.run(["taskkill", "/IM", "notepad.exe", "/F"], capture_output=True)

    # Tandem's own windows are drawn by the desktop app: on top, titled "Tandem".
    windows = subprocess.Popen([sys.executable, "-c", TANDEM_WINDOWS], stdout=subprocess.PIPE, text=True)
    try:
        check("the test's windows open", windows.stdout.readline().strip() == "ready")
        notes, tandem = {"x": 300, "y": 400}, {"x": 700, "y": 200}
        for at in (notes, tandem):
            helper.call("act", steps=[{"kind": "click", "at": at, "button": "left", "count": 1}, {"kind": "wait", "seconds": 0.5}], generation=0)
        title = ctypes.create_unicode_buffer(64)
        user32.GetWindowTextW(user32.GetForegroundWindow(), title, 64)
        check("Tandem's window has the keyboard", title.value == "Tandem", title.value)
        front = helper.call("info")["front"]
        check("the front app is the user's, not Tandem", front and front["name"].endswith("Notes"), str(front))
        for step in [{"kind": "type", "text": "yes\n"}, {"kind": "press", "keyCode": 36, "flags": 0}, {"kind": "hold", "keyCode": 0, "flags": 0}]:
            kept = helper.call("act", steps=[step], generation=0)
            check(f"{step['kind']} never goes to Tandem", kept["results"][0]["status"] == "failed", str(kept))
        helper.call("act", steps=[{"kind": "click", "at": notes, "button": "left", "count": 1}, {"kind": "wait", "seconds": 0.5}], generation=0)
        wrote = helper.call("act", steps=[{"kind": "type", "text": "hello"}], generation=0)
        check("typing goes on in the user's app", wrote["results"][0]["status"] == "done", str(wrote))
    finally:
        windows.kill()

    held = helper.call("act", steps=[{"kind": "hold", "flags": 0x20000}, {"kind": "wait", "seconds": 0.2}], generation=0)
    check("hold shift runs and lets go at the batch end", [r["status"] for r in held["results"]] == ["done", "done"] and not (user32.GetAsyncKeyState(0x10) & 0x8000), str(held))

    missing = helper.call("act", steps=[{"kind": "open", "app": "no-such-app-anywhere"}, {"kind": "wait", "seconds": 0}], generation=0)
    check("a missing app fails its line and ends the batch", len(missing["results"]) == 1 and missing["results"][0]["status"] == "failed", str(missing))

    ink = helper.call("act", steps=[{"kind": "angle", "degrees": 10}, {"kind": "ink", "shape": "circle", "points": [{"x": 50, "y": 50}], "radius": 10}], generation=0)
    check("ink fails with a plain reason", ink["results"][0]["status"] == "done" and ink["results"][1]["status"] == "failed" and "Mac" in ink["results"][1]["detail"], str(ink))

    # Escape twice from another process while a batch waits: an event, and the batch stops.
    request_id = helper.send("act", steps=[{"kind": "wait", "seconds": 8}], generation=0)
    time.sleep(0.5)
    send_inputs(key(0x1B), key(0x1B, True))
    time.sleep(0.15)
    send_inputs(key(0x1B), key(0x1B, True))
    stopped = helper.reply(request_id, seconds=5)
    check("Escape twice stops the batch", stopped.get("stopped") == "escape", str(stopped))
    try:
        event = helper.events.get(timeout=2)
    except queue.Empty:
        event = None
    check("Escape twice sends a stop event", event == {"event": "stop", "reason": "escape"}, str(event))

    # The server calls a running batch off: it lets go of what it held, and the next one is unaffected.
    request_id = helper.send("act", steps=[{"kind": "hold", "flags": 0x20000}, {"kind": "wait", "seconds": 8}], generation=0)
    time.sleep(1)
    helper.proc.stdin.write(json.dumps({"op": "cancel-act"}) + "\n")
    helper.proc.stdin.flush()
    cancelled = helper.reply(request_id, seconds=5)
    check("a cancel stops the running batch", cancelled.get("stopped") == "cancelled", str(cancelled))
    check("a cancelled batch holds no key", user32.GetAsyncKeyState(0x10) & 0x8000 == 0)
    after = helper.call("act", steps=[{"kind": "wait", "seconds": 0.1}], generation=0)
    check("the batch after a cancel runs", "stopped" not in after, str(after))
    user32.SetCursorPos(700, 500)
    helper.call("act", steps=[{"kind": "move", "at": {"x": 150, "y": 150}, "preset": "fast"}], generation=0)
    helper.call("pointer-home")
    home = wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(home))
    check("pointer-home gives the cursor back", (home.x, home.y) == (700, 500), str((home.x, home.y)))

    # The Control key alone, only for the live session.
    def control(*moves):
        for up, seconds in moves:
            send_inputs(key(0xA2, up))
            time.sleep(seconds)

    def said():
        time.sleep(0.3)
        events = []
        while not helper.events.empty():
            events.append(helper.events.get().get("action"))
        return events

    double = [(False, 0.05), (True, 0.05), (False, 0.05), (True, 0.05)]
    held = [(False, 0.05), (True, 0.05), (False, 1.3), (True, 0)]
    control(*double)
    check("Control is nobody's without the live session", said() == [])
    helper.call("voice", careful=False, realtime=True, provider="apple", session=True)
    control(*double)
    events = said()
    check("Control twice is a double press", events == ["pressed", "double-press"], str(events))
    request_id = helper.send("act", steps=[{"kind": "wait", "seconds": 3}], generation=0)
    control(*held)
    events = said()
    check("Control held is push-to-talk, also during a batch", events == ["pressed", "hold", "hold-ended"], str(events))
    helper.reply(request_id)
    control((False, 0.05), (True, 0.05), (False, 0.6), (True, 0))
    events = said()
    check("a slow press is neither", events == ["pressed", "abandoned"], str(events))
    control((False, 0.05), (True, 0.05), (False, 0.05))
    send_inputs(key(0x7E), key(0x7E, True))  # F15
    control((True, 0))
    events = said()
    check("another key makes it a shortcut", events == ["pressed", "abandoned"], str(events))
    for _ in range(2):
        helper.call("act", steps=[{"kind": "hold", "flags": 0x40000}, {"kind": "wait", "seconds": 0.05}], generation=0)
    events = said()
    check("the agent's Control is not the person's", events == [], str(events))
    # A release no hook sees, as when an administrator's window takes the keyboard.
    control((False, 0.05), (True, 0.05), (False, 1.3))
    send_inputs(key(0xA2, True, TAG))
    time.sleep(1)
    events = said()
    check("a release nobody reported still ends push-to-talk", events == ["pressed", "hold", "hold-ended"], str(events))
    # Held on, the key repeats, also when the agent's own Control goes up meanwhile.
    control((False, 0.05), (True, 0.05), (False, 1.3))
    request_id = helper.send("act", steps=[{"kind": "hold", "flags": 0x40000}, {"kind": "wait", "seconds": 0.05}], generation=0)
    control(*[(False, 0.1)] * 12)
    helper.reply(request_id)
    events = said()
    check("the agent's Control doesn't end push-to-talk", events == ["pressed", "hold"], str(events))
    control((True, 0))
    check("letting go then does", said() == ["hold-ended"])
    helper.call("voice", careful=False, realtime=False, provider="apple")
    control(*double)
    check("the live session's end ends the gestures", said() == [])

    # A person's mouse move while the agent holds the pointer ends the batch and keeps their cursor.
    request_id = helper.send("act", steps=[{"kind": "move", "at": {"x": 400, "y": 400}, "preset": "fast"}, {"kind": "wait", "seconds": 8}], generation=0)
    time.sleep(0.5)
    send_inputs(nudge_mouse(40, 25))
    took = helper.reply(request_id, seconds=5)
    check("moving the mouse hands it back", took.get("stopped") == "user-input", str(took))
    check("no stop event for a takeover", helper.events.empty())

    # Typing, unlike the mouse, stops no batch, so the server asks how long ago it was.
    send_inputs(key(0x10), key(0x10, True))
    time.sleep(0.1)
    idle = helper.call("info").get("userIdleMs")
    check("info tells the person just typed", idle is not None and idle < 1000, str(idle))
    time.sleep(1.2)
    helper.call("act", steps=[{"kind": "move", "at": {"x": 300, "y": 300}, "preset": "fast"}, {"kind": "hold", "flags": 0x20000}, {"kind": "release"}], generation=0)
    helper.call("pointer-home")
    time.sleep(0.1)
    idle = helper.call("info").get("userIdleMs")
    check("the agent's own keys and moves are not the person's", idle is not None and idle >= 1200, str(idle))

    # The turn ends: the cursor goes back where the person left it.
    point = wintypes.POINT()
    user32.SetCursorPos(700, 500)
    helper.call("act", steps=[{"kind": "move", "at": {"x": 150, "y": 150}, "preset": "fast"}], generation=0)
    helper.call("status", working=False, text="Done")
    user32.GetCursorPos(ctypes.byref(point))
    check("the cursor goes home when the turn ends", (point.x, point.y) == (700, 500), str((point.x, point.y)))

    for op, params in [("cursor", {"style": "named", "color": "#ff0000"}), ("voice", {"careful": True, "realtime": False, "provider": "apple"}), ("stream", {"fps": 0}), ("status", {"working": True, "text": "Thinking"})]:
        check(f"{op} answers ok", helper.reply(helper.send(op, **params))["ok"])
    for op in ["launcher", "listening", "speak", "read_screen", "no-such-op"]:
        value = helper.reply(helper.send(op))
        check(f"{op} fails with a reason", value["ok"] is False and bool(value.get("error")), str(value))
    value = helper.reply(helper.send("capture", display=-12345, width=10, height=10, jpeg=True))
    check("capture of a missing display fails", value["ok"] is False, str(value))

    helper.proc.stdin.close()
    try:
        helper.proc.wait(timeout=5)
        check("exits when stdin closes", True)
    except subprocess.TimeoutExpired:
        helper.proc.kill()
        check("exits when stdin closes", False)

    print(f"{check.failed} failed")
    return 1 if check.failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
