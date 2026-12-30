import * as NodeEvents from "node:events";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
  macSettingsAcceptsAppDrop,
  settingsHelperBoundsOutside,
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

it("offers dragging only before macOS 27.3", () => {
  const versions = ["26.6.2", "27.2.1", "27.3", "28.0"];
  expect(versions.map(macSettingsAcceptsAppDrop)).toEqual([true, true, false, false]);
});

it.each([
  { room: "below", x: 335, y: 120, width: 740, height: 625 },
  { room: "above", x: 335, y: 404, width: 740, height: 625 },
  { room: "right", x: 200, y: 40, width: 740, height: 1000 },
  { room: "left", x: 980, y: 40, width: 740, height: 1000 },
])("keeps the helper on screen and off System Settings with room $room", (settings) => {
  const workArea = { x: 0, y: 33, width: 1728, height: 1021 };
  const helper = settingsHelperBoundsOutside({ ...settings, frontmost: true }, workArea);
  expect(helper.x).toBeGreaterThanOrEqual(workArea.x);
  expect(helper.y).toBeGreaterThanOrEqual(workArea.y);
  expect(helper.x + helper.width).toBeLessThanOrEqual(workArea.x + workArea.width);
  expect(helper.y + helper.height).toBeLessThanOrEqual(workArea.y + workArea.height);
  const overlaps =
    helper.x < settings.x + settings.width &&
    helper.x + helper.width > settings.x &&
    helper.y < settings.y + settings.height &&
    helper.y + helper.height > settings.y;
  expect(overlaps).toBe(false);
});
