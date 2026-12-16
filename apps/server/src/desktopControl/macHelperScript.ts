/**
 * JXA run by `osascript -l JavaScript`, so desktop control needs no native module. `info` reports
 * displays (global top-left points), the front app, the pointer and Accessibility trust. `act`
 * posts already-parsed steps in global points and checks, before each step, that Escape is up and
 * that the step does not land on TruHub itself. It prints one JSON line.
 */
export const MAC_HELPER_SCRIPT = String.raw`
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");
// The bridge cannot pass a JS string as UniChar*; raw pointers from NSData can.
ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);

const ESCAPE = 53;
const RETURN = 36;
const HID_STATE = 1;

function displays() {
  const screens = $.NSScreen.screens.js;
  const mainHeight = screens[0].frame.size.height;
  const seen = {};
  const out = [];
  screens.forEach(function (screen, index) {
    const f = screen.frame;
    const d = {
      x: f.origin.x,
      y: mainHeight - (f.origin.y + f.size.height),
      width: f.size.width,
      height: f.size.height,
      main: index === 0,
    };
    const key = [d.x, d.y, d.width, d.height].join(",");
    if (seen[key]) return;
    seen[key] = true;
    out.push(d);
  });
  return out;
}

function front() {
  const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (app.isNil()) return null;
  return { pid: Number(app.processIdentifier), name: ObjC.unwrap(app.localizedName) };
}

function pointer() {
  const l = $.CGEventGetLocation($.CGEventCreate(null));
  return { x: l.x, y: l.y };
}

function windowAt(p) {
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    if (w.kCGWindowAlpha === 0) continue;
    const b = w.kCGWindowBounds;
    if (p.x >= b.X && p.x < b.X + b.Width && p.y >= b.Y && p.y < b.Y + b.Height) {
      return { pid: w.kCGWindowOwnerPID, name: w.kCGWindowOwnerName || "" };
    }
  }
  return null;
}

function post(event) {
  $.CGEventPost(0, event);
}

function mouse(type, p, button, clickState) {
  const event = $.CGEventCreateMouseEvent(null, type, { x: p.x, y: p.y }, button);
  if (clickState) $.CGEventSetIntegerValueField(event, 1, clickState);
  post(event);
}

function key(code, flags, down, text) {
  const event = $.CGEventCreateKeyboardEvent(null, code, down);
  $.CGEventSetFlags(event, flags);
  if (text) $.CGEventKeyboardSetUnicodeString(event, text.length, text.data.bytes);
  post(event);
}

function typeText(text) {
  const segments = text.split("\n");
  segments.forEach(function (segment, index) {
    if (index > 0) {
      key(RETURN, 0, true);
      key(RETURN, 0, false);
      delay(0.01);
    }
    let start = 0;
    while (start < segment.length) {
      let end = Math.min(start + 20, segment.length);
      const last = segment.charCodeAt(end - 1);
      if (end < segment.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
      const ns = $.NSString.alloc.initWithString(segment.slice(start, end));
      const chunk = { length: Number(ns.length), data: ns.dataUsingEncoding($.NSUTF16LittleEndianStringEncoding) };
      key(0, 0, true, chunk);
      key(0, 0, false, chunk);
      delay(0.01);
      start = end;
    }
  });
}

function run(argv) {
  if (argv[0] === "info") {
    return JSON.stringify({
      displays: displays(),
      front: front(),
      pointer: pointer(),
      accessibility: $.AXIsProcessTrusted(),
    });
  }
  const input = JSON.parse(argv[1]);
  if (!$.AXIsProcessTrusted()) return JSON.stringify({ accessibility: false, results: [] });
  const ours = function (owner) {
    if (!owner) return false;
    if (input.protectPids.indexOf(owner.pid) !== -1) return true;
    return input.protectNames.some(function (name) {
      return owner.name === name || owner.name.indexOf(name + " ") === 0;
    });
  };
  const results = [];
  for (let i = 0; i < input.steps.length; i++) {
    const c = input.steps[i];
    if ($.CGEventSourceKeyState(HID_STATE, ESCAPE)) {
      return JSON.stringify({ accessibility: true, results: results, stopped: "escape" });
    }
    const points = c.kind === "click" ? [c.at] : c.kind === "drag" ? [c.from, c.to] : [];
    if (points.some(function (p) { return ours(windowAt(p)); })) {
      results.push({ status: "refused", detail: "on-truhub-window" });
      break;
    }
    if ((c.kind === "type" || c.kind === "press") && ours(front())) {
      results.push({ status: "refused", detail: "truhub-in-front" });
      break;
    }
    if (c.kind === "click") {
      const down = c.button === "right" ? 3 : 1;
      const button = c.button === "right" ? 1 : 0;
      mouse(5, c.at, 0);
      for (let n = 1; n <= c.count; n++) {
        mouse(down, c.at, button, n);
        mouse(down + 1, c.at, button, n);
        delay(0.02);
      }
    } else if (c.kind === "move") {
      mouse(5, c.at, 0);
    } else if (c.kind === "drag") {
      mouse(5, c.from, 0);
      mouse(1, c.from, 0);
      for (let s = 1; s <= 12; s++) {
        mouse(6, { x: c.from.x + ((c.to.x - c.from.x) * s) / 12, y: c.from.y + ((c.to.y - c.from.y) * s) / 12 }, 0);
        delay(0.01);
      }
      mouse(2, c.to, 0);
    } else if (c.kind === "scroll") {
      if (c.at) mouse(5, c.at, 0);
      const dy = c.direction === "up" ? c.amount : c.direction === "down" ? -c.amount : 0;
      const dx = c.direction === "left" ? c.amount : c.direction === "right" ? -c.amount : 0;
      post($.CGEventCreateScrollWheelEvent2(null, 1, 2, dy, dx, 0));
    } else if (c.kind === "type") {
      typeText(c.text);
    } else if (c.kind === "press") {
      key(c.keyCode, c.flags, true);
      key(c.keyCode, c.flags, false);
    } else if (c.kind === "open") {
      if (!$.NSWorkspace.sharedWorkspace.launchApplication($(c.app))) {
        results.push({ status: "failed", detail: "no-such-app" });
        break;
      }
    } else if (c.kind === "wait") {
      delay(c.seconds);
    }
    results.push({ status: "done" });
    delay(0.05);
  }
  return JSON.stringify({ accessibility: true, results: results });
}
`;
