import { EnvironmentId, ThreadId, type DesktopNotchState } from "@t3tools/contracts";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import { NOTCH_PAGE_SIZE_CHANNEL } from "../ipc/channels.ts";
import { makeNotchWindow, notchWindowBounds, resolveNotchPlacement } from "./NotchWindow.ts";

const native = vi.hoisted(() => {
  const ipcListeners = new Map<string, (event: unknown, raw: unknown) => void>();
  const screenListeners = new Map<string, () => void>();
  const windows: Array<{
    visible: boolean;
    destroyed: boolean;
    whenDestroyed: Promise<void>;
    bounds: { x: number; y: number; width: number; height: number } | null;
    finishLoad: () => void;
  }> = [];
  const page = { failLoad: false };
  const builtIn = {
    internal: true,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 37, width: 1512, height: 945 },
  };
  class FakeWindow {
    readonly destruction = Promise.withResolvers<void>();
    readonly record = {
      visible: false,
      destroyed: false,
      whenDestroyed: this.destruction.promise,
      bounds: null as { x: number; y: number; width: number; height: number } | null,
      finishLoad: () => {},
    };
    readonly webContents = {
      id: 7,
      send: () => {},
      once: (_event: string, listener: () => void) => {
        this.record.finishLoad = listener;
      },
    };
    constructor() {
      windows.push(this.record);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    once() {}
    loadURL() {
      return page.failLoad ? Promise.reject(new Error("load failed")) : Promise.resolve();
    }
    isDestroyed() {
      return this.record.destroyed;
    }
    isVisible() {
      return this.record.visible;
    }
    showInactive() {
      this.record.visible = true;
    }
    hide() {
      this.record.visible = false;
    }
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      this.record.bounds = bounds;
    }
    destroy() {
      this.record.destroyed = true;
      this.destruction.resolve();
    }
  }
  return { ipcListeners, screenListeners, windows, page, builtIn, FakeWindow };
});

vi.mock("electron", () => ({
  ipcMain: {
    on: (channel: string, listener: (event: unknown, raw: unknown) => void) =>
      native.ipcListeners.set(channel, listener),
    removeListener: (channel: string) => native.ipcListeners.delete(channel),
  },
  screen: {
    getAllDisplays: () => [native.builtIn],
    getPrimaryDisplay: () => native.builtIn,
    on: (event: string, listener: () => void) => native.screenListeners.set(event, listener),
    removeListener: (event: string) => native.screenListeners.delete(event),
  },
}));

const state: DesktopNotchState = {
  threads: [
    {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      title: "Add a contact page",
      project: "Website",
      tone: "approval",
      label: "Pending Approval",
    },
  ],
  moreCount: 0,
  labels: { open: "Open thread", dismiss: "Dismiss" },
};

function openNotch() {
  const notch = makeNotchWindow({
    preloadPath: "notch-preload.cjs",
    createWindow: () => new native.FakeWindow() as unknown as BrowserWindow,
    onAction: () => {},
  });
  notch.setState(state);
  const window = native.windows.at(-1)!;
  window.finishLoad();
  native.ipcListeners.get(NOTCH_PAGE_SIZE_CHANNEL)!(
    { sender: { id: 7 } },
    { width: 460, height: 37 },
  );
  return { notch, window };
}

describe("makeNotchWindow", () => {
  it("shows again after hiding even when the page keeps its size", () => {
    const { notch, window } = openNotch();
    expect(window.visible).toBe(true);

    notch.setState(null);
    expect(window.visible).toBe(false);

    notch.setState(state);
    expect(window.visible).toBe(true);
    notch.destroy();
  });

  it("follows the screen when it moves without the panel changing size", () => {
    const { notch, window } = openNotch();
    expect(window.bounds).toEqual({ x: 526, y: 0, width: 460, height: 37 });

    native.builtIn.bounds = { ...native.builtIn.bounds, x: 1920 };
    native.screenListeners.get("display-metrics-changed")!();
    expect(window.bounds).toEqual({ x: 2446, y: 0, width: 460, height: 37 });
    native.builtIn.bounds = { ...native.builtIn.bounds, x: 0 };
    notch.destroy();
  });

  it("replaces a window whose page failed to load", async () => {
    native.page.failLoad = true;
    const notch = makeNotchWindow({
      preloadPath: "notch-preload.cjs",
      createWindow: () => new native.FakeWindow() as unknown as BrowserWindow,
      onAction: () => {},
    });
    notch.setState(state);
    const failed = native.windows.at(-1)!;
    native.page.failLoad = false;
    await failed.whenDestroyed;

    notch.setState(state);
    expect(native.windows.at(-1)).not.toBe(failed);
    notch.destroy();
  });
});

const display = (
  internal: boolean,
  menuBarHeight: number,
  x = 0,
): Parameters<typeof resolveNotchPlacement>[1] => ({
  internal,
  bounds: { x, y: 0, width: 1512, height: 982 },
  workArea: { x, y: menuBarHeight, width: 1512, height: 982 - menuBarHeight },
});

describe("resolveNotchPlacement", () => {
  it("prefers the built-in screen when its menu bar is notch height", () => {
    const external = display(false, 24, -1920);
    const builtIn = display(true, 37);
    expect(resolveNotchPlacement([external, builtIn], external)).toEqual({
      display: builtIn,
      barHeight: 37,
      hasNotch: true,
    });
  });

  it("falls back to the primary screen when no screen has a notch", () => {
    const builtIn = display(true, 24);
    const external = display(false, 24, 1512);
    expect(resolveNotchPlacement([builtIn, external], external)).toEqual({
      display: external,
      barHeight: 24,
      hasNotch: false,
    });
  });
});

describe("notchWindowBounds", () => {
  it("centers the window on the screen's top edge", () => {
    expect(
      notchWindowBounds({ x: -1920, y: 0, width: 1920, height: 1080 }, { width: 460, height: 37 }),
    ).toEqual({ x: -1190, y: 0, width: 460, height: 37 });
  });
});
