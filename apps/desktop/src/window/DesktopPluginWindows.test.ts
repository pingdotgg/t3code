import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { BrowserWindow } from "electron";
import * as NodeEvents from "node:events";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  isPluginThreadWindowContent,
  isPluginThreadWindowSender,
  keepPluginWindowInTray,
  registerPluginThreadWindow,
  threadPopoutUrl,
} from "./DesktopPluginWindows.ts";

const electron = vi.hoisted(() => ({
  createFromPath: vi.fn(),
  buildFromTemplate: vi.fn(),
  destroy: vi.fn(),
  setTooltip: vi.fn(),
  setMenu: vi.fn(),
  on: vi.fn(),
}));
vi.mock("electron", () => ({
  nativeImage: { createFromPath: electron.createFromPath },
  Menu: { buildFromTemplate: electron.buildFromTemplate },
  Tray: class {
    destroy = electron.destroy;
    setToolTip = electron.setTooltip;
    setContextMenu = electron.setMenu;
    on = electron.on;
  },
}));

describe("desktop plugin tray", () => {
  it("hides the window with a recoverable tray icon until it is shown again", () => {
    const window = Object.assign(new NodeEvents.EventEmitter(), { hide: vi.fn() });
    const reopen = vi.fn();
    const quit = vi.fn();
    const resized = {};
    const resize = vi.fn(() => resized);
    electron.createFromPath.mockReturnValue({ isEmpty: () => false, resize });
    expect(
      keepPluginWindowInTray(
        window as unknown as BrowserWindow,
        "icon.png",
        "T3 Code",
        18,
        reopen,
        quit,
      ),
    ).toBe(true);
    expect(window.hide).toHaveBeenCalledOnce();
    expect(electron.setTooltip).toHaveBeenCalledWith("T3 Code");
    expect(resize).toHaveBeenCalledWith({ width: 18 });
    expect(electron.buildFromTemplate).toHaveBeenCalledWith([
      { label: "Open T3 Code", click: reopen },
      { type: "separator" },
      { label: "Quit T3 Code", click: quit },
    ]);
    window.emit("show");
    expect(electron.destroy).toHaveBeenCalledOnce();
    window.emit("closed");
    expect(electron.destroy).toHaveBeenCalledOnce();
  });

  it("leaves the window visible if a tray icon cannot be loaded", () => {
    const window = Object.assign(new NodeEvents.EventEmitter(), { hide: vi.fn() });
    electron.createFromPath.mockReturnValue({ isEmpty: () => true });
    expect(
      keepPluginWindowInTray(
        window as unknown as BrowserWindow,
        "missing.png",
        "T3 Code",
        18,
        vi.fn(),
        vi.fn(),
      ),
    ).toBe(false);
    expect(window.hide).not.toHaveBeenCalled();
  });
});

describe("desktop plugin thread windows", () => {
  it("opens a scoped route under the local renderer origin", () => {
    expect(
      threadPopoutUrl("t3code://app/", {
        environmentId: EnvironmentId.make("remote/environment"),
        threadId: ThreadId.make("thread#one"),
      }),
    ).toBe("t3code://app/#/remote%2Fenvironment/thread%23one");
  });

  it("only trusts the registered application's top frame while its window exists", () => {
    const mainFrame = {};
    const sender = { id: 310 };
    const once = vi.fn<(_event: string, callback: () => void) => void>();
    registerPluginThreadWindow({
      webContents: { id: sender.id, mainFrame },
      isDestroyed: () => false,
      once,
    } as unknown as BrowserWindow);

    expect(isPluginThreadWindowContent(sender.id)).toBe(true);
    expect(isPluginThreadWindowSender({ sender, senderFrame: mainFrame })).toBe(true);
    expect(isPluginThreadWindowSender({ sender, senderFrame: {} })).toBe(false);
    expect(isPluginThreadWindowSender({ sender: { id: 311 }, senderFrame: mainFrame })).toBe(false);

    once.mock.calls[0]![1]();
    expect(isPluginThreadWindowContent(sender.id)).toBe(false);
    expect(isPluginThreadWindowSender({ sender, senderFrame: mainFrame })).toBe(false);
  });
});
