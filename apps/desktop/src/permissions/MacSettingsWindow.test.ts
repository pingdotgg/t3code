import * as NodeEvents from "node:events";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { helperHtml } from "./MacPermissionHelper.ts";
import {
  macSettingsSupportsAppDrop,
  settingsHelperBounds,
  watchMacSettingsWindow,
} from "./MacSettingsWindow.ts";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
let child: NodeEvents.EventEmitter & {
  stdin: { on: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  stdout: NodeEvents.EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
};
beforeEach(() => {
  child = Object.assign(new NodeEvents.EventEmitter(), {
    stdin: { on: vi.fn(), end: vi.fn() },
    stdout: Object.assign(new NodeEvents.EventEmitter(), { setEncoding: vi.fn() }),
    kill: vi.fn(),
  });
  mocks.spawn.mockReturnValue(child);
});
it("decodes partial updates and stops the one watcher process on disposal", () => {
  const changed = vi.fn();
  const unavailable = vi.fn();
  const stop = watchMacSettingsWindow(changed, unavailable);
  const state = { x: 10, y: 20, width: 723, height: 719, frontmost: true };
  const line = JSON.stringify(state);
  child.stdout.emit("data", line.slice(0, 8));
  expect(changed).not.toHaveBeenCalled();
  child.stdout.emit("data", line.slice(8) + "\nnull\n");
  expect(changed.mock.calls).toEqual([[state], [null]]);
  stop();
  expect(child.kill).toHaveBeenCalledOnce();
  child.emit("exit", 0);
  expect(changed).toHaveBeenCalledTimes(2);
});

describe("macSettingsSupportsAppDrop", () => {
  it("disables drag-and-drop starting on macOS 27.3 and keeps it on earlier releases", () => {
    expect(macSettingsSupportsAppDrop("14.7.1")).toBe(true);
    expect(macSettingsSupportsAppDrop("15.5")).toBe(true);
    expect(macSettingsSupportsAppDrop("26.6.2")).toBe(true);
    expect(macSettingsSupportsAppDrop("27")).toBe(true);
    expect(macSettingsSupportsAppDrop("27.0.1")).toBe(true);
    expect(macSettingsSupportsAppDrop("27.1")).toBe(true);
    expect(macSettingsSupportsAppDrop("27.2.1")).toBe(true);
    expect(macSettingsSupportsAppDrop("27.3")).toBe(false);
    expect(macSettingsSupportsAppDrop("27.3.0")).toBe(false);
    expect(macSettingsSupportsAppDrop("27.3.1")).toBe(false);
    expect(macSettingsSupportsAppDrop("27.10.0")).toBe(false);
    expect(macSettingsSupportsAppDrop("28.0")).toBe(false);
    expect(macSettingsSupportsAppDrop(undefined)).toBe(true);
    expect(macSettingsSupportsAppDrop("")).toBe(true);
    expect(macSettingsSupportsAppDrop("unknown")).toBe(true);
  });
});

describe("settingsHelperBounds", () => {
  const workArea = { x: 0, y: 33, width: 1728, height: 1021 };

  it("anchors inside the bottom of System Settings before macOS 27.3", () => {
    const bounds = settingsHelperBounds({
      x: 335,
      y: 404,
      width: 740,
      height: 625,
      frontmost: true,
    });
    expect(bounds).toEqual({ x: 567, y: 873, width: 492, height: 140 });
  });

  it("places the macOS 27.3+ helper below System Settings when room exists", () => {
    const settings = { x: 335, y: 120, width: 740, height: 625, frontmost: true };
    const bounds = settingsHelperBounds(settings, { placement: "outside", workArea });
    expect(bounds).toEqual({ x: 425, y: 757, width: 560, height: 140 });
    expect(bounds.y).toBeGreaterThan(settings.y + settings.height);
  });

  it("places the macOS 27.3+ helper above System Settings when near the bottom of the screen", () => {
    const settings = { x: 335, y: 404, width: 740, height: 625, frontmost: true };
    const bounds = settingsHelperBounds(settings, { placement: "outside", workArea });
    expect(bounds).toEqual({ x: 425, y: 252, width: 560, height: 140 });
    expect(bounds.y + bounds.height).toBeLessThan(settings.y);
  });

  it("places the macOS 27.3+ helper beside System Settings when full height", () => {
    const rightSpaceSettings = { x: 200, y: 40, width: 740, height: 1000, frontmost: true };
    const rightBounds = settingsHelperBounds(rightSpaceSettings, {
      placement: "outside",
      workArea,
    });
    expect(rightBounds).toEqual({ x: 952, y: 56, width: 420, height: 140 });
    expect(rightBounds.x).toBeGreaterThan(rightSpaceSettings.x + rightSpaceSettings.width);

    const leftSpaceSettings = { x: 980, y: 40, width: 740, height: 1000, frontmost: true };
    const leftBounds = settingsHelperBounds(leftSpaceSettings, { placement: "outside", workArea });
    expect(leftBounds).toEqual({ x: 548, y: 56, width: 420, height: 140 });
    expect(leftBounds.x + leftBounds.width).toBeLessThan(leftSpaceSettings.x);
  });

  it("keeps the macOS 27.3+ helper clear of the bottom + button when Settings fills the display", () => {
    const settings = { x: 0, y: 33, width: 1728, height: 1021, frontmost: true };
    const bounds = settingsHelperBounds(settings, { placement: "outside", workArea });
    expect(bounds).toEqual({ x: 692, y: 89, width: 560, height: 140 });
    expect(bounds.y + bounds.height).toBeLessThan(settings.y + settings.height - 200);
  });

  it("clamps outside placement into negative-origin secondary displays", () => {
    const secondary = { x: -1440, y: -900, width: 1440, height: 875 };
    const settings = { x: -1430, y: -860, width: 740, height: 625, frontmost: true };
    const bounds = settingsHelperBounds(settings, { placement: "outside", workArea: secondary });
    expect(bounds.x).toBeGreaterThanOrEqual(secondary.x);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(secondary.x + secondary.width);
    expect(bounds.y).toBeGreaterThan(settings.y + settings.height);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(secondary.y + secondary.height);
  });
});

describe("helperHtml", () => {
  it("renders click-plus instructions and disables dragging on macOS 27.3+", () => {
    const html = helperHtml("accessibility", "data:image/png;base64,AA==", { supportsDrag: false });
    expect(html).toContain("Click + and choose T3 Code");
    expect(html).toContain('draggable="false"');
    expect(html).toContain('aria-label="Reveal T3 Code in Finder"');
    expect(html).toContain("Show in Finder");
    expect(html).not.toContain("Drag T3 Code into the list above");
  });

  it("keeps drag instructions and draggable state before macOS 27.3", () => {
    const html = helperHtml("screen-recording", "data:image/png;base64,AA==", {
      supportsDrag: true,
    });
    expect(html).toContain("↑ Drag T3 Code into the list above");
    expect(html).toContain('draggable="true"');
    expect(html).toContain(
      'aria-label="Drag T3 Code to System Settings, or click to reveal in Finder"',
    );
    expect(html).toContain('<span class="action"></span>');
  });
});
