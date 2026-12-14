import { afterEach, expect, it, vi } from "vite-plus/test";
import { createDuoControl, duoFoldState, type DuoCommand } from "./duoControl.ts";
afterEach(() => vi.useRealTimers());

it("coalesces hinge edits behind acknowledgements and lets a preset replace queued edits", () => {
  const send = vi.fn((_request: { requestId: number; command: DuoCommand }) => true);
  const onChange = vi.fn();
  const queue = createDuoControl({ send, onChange });
  queue.enqueue({ control: "angle", value: 40 });
  queue.enqueue({ control: "angle", value: 50 });
  queue.enqueue({ control: "angle", value: 60 });
  expect(send).toHaveBeenCalledTimes(1);
  queue.receive({ requestId: 1, ok: true });
  expect(send.mock.calls[1]?.[0]).toEqual({
    requestId: 2,
    command: { control: "angle", value: 60 },
  });
  queue.enqueue({ control: "angle", value: 100 });
  queue.enqueue({ control: "pose", value: "tent" });
  queue.receive({ requestId: 2, ok: true });
  expect(send.mock.calls[2]?.[0]).toEqual({
    requestId: 3,
    command: { control: "pose", value: "tent" },
  });
  queue.receive({ requestId: 3, ok: true });
  expect(onChange).toHaveBeenLastCalledWith({ pending: false, requested: null, error: null });
  queue.clear();
});

// regression: #16630 fold controls follow the phone's orientation on each screen
it.each([
  [
    "vertical phone, closed",
    { screenId: 1, orientation: "portrait", hingeAngle: 0 },
    "closed",
    true,
  ],
  [
    "vertical phone opened as a book",
    { screenId: 3, orientation: "landscape_left", hingeAngle: 180 },
    "open",
    true,
  ],
] as const)("reads a %s", (_name, screen, fold, phoneVertical) => {
  expect(duoFoldState(screen)).toEqual({ fold, stand: false, phoneVertical, settled: true });
});
