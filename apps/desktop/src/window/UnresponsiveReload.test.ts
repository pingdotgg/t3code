import * as NodeEvents from "node:events";

import type * as Electron from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import { offerReloadWhenUnresponsive } from "./UnresponsiveReload.ts";

function hungWindow() {
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    forcefullyCrashRenderer: vi.fn(),
  });
  const window = Object.assign(new NodeEvents.EventEmitter(), {
    webContents,
    isDestroyed: () => false,
  });
  const answers: Array<(response: number) => void> = [];
  const signals: AbortSignal[] = [];
  const ask = vi.fn((_owner: unknown, options: Electron.MessageBoxOptions) => {
    if (options.signal) signals.push(options.signal);
    return new Promise<{ response: number }>((resolve) => {
      answers.push((response) => resolve({ response }));
    });
  });
  offerReloadWhenUnresponsive(window as unknown as Electron.BrowserWindow, ask);
  return { webContents, ask, answers, signals };
}

describe("offerReloadWhenUnresponsive", () => {
  it("ends the hung renderer only when the user picks Reload", async () => {
    const { webContents, ask, answers } = hungWindow();
    webContents.emit("unresponsive");
    webContents.emit("unresponsive");
    expect(ask).toHaveBeenCalledTimes(1);
    const options = ask.mock.calls[0]![1];
    expect(options.defaultId).toBe(1);
    expect(options.cancelId).toBe(1);

    answers[0]!(1);
    await Promise.resolve();
    expect(webContents.forcefullyCrashRenderer).not.toHaveBeenCalled();

    webContents.emit("unresponsive");
    answers[1]!(0);
    await Promise.resolve();
    expect(webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
  });

  it("withdraws the question when the page answers again, and ignores a late Reload", async () => {
    const { webContents, answers, signals } = hungWindow();
    webContents.emit("unresponsive");
    webContents.emit("responsive");
    expect(signals[0]!.aborted).toBe(true);

    answers[0]!(0);
    await Promise.resolve();
    expect(webContents.forcefullyCrashRenderer).not.toHaveBeenCalled();
  });
});
