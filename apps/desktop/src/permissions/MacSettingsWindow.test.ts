import * as NodeEvents from "node:events";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { settingsHelperPlacement, watchMacSettingsWindow } from "./MacSettingsWindow.ts";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
let child: NodeEvents.EventEmitter & {
  stdout: NodeEvents.EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
};
beforeEach(() => {
  child = Object.assign(new NodeEvents.EventEmitter(), {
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

it.each([
  [0, 100, 1300, 800, "←", 708, 330],
  [550, 100, 1300, 800, "→", 182, 330],
  [0, 24, 800, 900, "↑", 170, 632],
  [0, 220, 800, 900, "↓", 170, 72],
  [-40, -80, 650, 500, "", 0, 360],
])(
  "places the guide for Settings at (%i, %i) in a %i × %i work area",
  (x, y, width, height, arrow, gx, gy) => {
    const origin = -1400;
    const placement = settingsHelperPlacement(
      { x: origin + Number(x), y: Number(y), width: 700, height: 600, frontmost: true },
      { x: origin, y: 0, width: Number(width), height: Number(height) },
    );
    expect(placement).toEqual({
      arrow,
      bounds: { x: origin + Number(gx), y: gy, width: 360, height: 140 },
    });
  },
);
