import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  holdMessagesForLaunch,
  holdSocketForLaunch,
  LAUNCH_PAINT_LIMIT_MS,
  openLaunchPaintGate,
  openLaunchPaintGateInBackground,
  shutLaunchPaintGate,
  whenLaunchPainted,
} from "./launchPaintGate";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => {
  openLaunchPaintGate();
  vi.useRealTimers();
});

function socket() {
  const delivered: Array<number> = [];
  return { ...holdMessagesForLaunch((message: number) => delivered.push(message)), delivered };
}

it("passes messages straight on when no launch holds them", async () => {
  const { receive, delivered } = socket();
  receive(1);
  expect(delivered).toEqual([1]);
  await whenLaunchPainted();
});

it("holds each socket's messages in order until the first frame, then no more", async () => {
  shutLaunchPaintGate();
  const [a, b] = [socket(), socket()];
  const painted = vi.fn();
  void whenLaunchPainted().then(painted);
  for (const message of [1, 2, 3]) a.receive(message);
  b.receive(4);
  await Promise.resolve();
  expect([a.delivered, b.delivered]).toEqual([[], []]);
  expect(painted).not.toHaveBeenCalled();

  // A socket that closes gives up its own messages only.
  b.flush();
  expect([a.delivered, b.delivered]).toEqual([[], [4]]);

  openLaunchPaintGate();
  a.receive(5);
  expect([a.delivered, b.delivered]).toEqual([[1, 2, 3, 5], [4]]);
  await Promise.resolve();
  expect(painted).toHaveBeenCalled();
});

it("ends at its limit, also when the timers of a left app do not run", () => {
  shutLaunchPaintGate();
  const a = socket();
  a.receive(1);
  vi.advanceTimersByTime(LAUNCH_PAINT_LIMIT_MS);
  expect(a.delivered).toEqual([1]);

  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["performance"] });
  shutLaunchPaintGate();
  a.receive(2);
  vi.advanceTimersByTime(LAUNCH_PAINT_LIMIT_MS);
  a.receive(3);
  expect(a.delivered).toEqual([1, 2, 3]);
});

it("holds only the messages of React Native's socket, and none past its close", () => {
  const open = () => {
    const socket = new EventTarget();
    holdSocketForLaunch(socket);
    const events: Array<unknown> = [];
    for (const type of ["open", "message", "close"]) {
      socket.addEventListener(type, (event) =>
        events.push(event instanceof MessageEvent ? event.data : event.type),
      );
    }
    const receive = (data: string) => socket.dispatchEvent(new MessageEvent("message", { data }));
    return { socket, events, receive };
  };
  shutLaunchPaintGate();
  const [staying, closing] = [open(), open()];
  for (const { socket, receive } of [staying, closing]) {
    socket.dispatchEvent(new Event("open"));
    receive("first");
    receive("second");
  }
  closing.socket.dispatchEvent(new Event("close"));
  expect(closing.events).toEqual(["open", "first", "second", "close"]);
  expect(staying.events).toEqual(["open"]);
  openLaunchPaintGate();
  staying.receive("third");
  expect(staying.events).toEqual(["open", "first", "second", "third"]);
});

it("opens when the app is left, not because an Android launch starts in the background", () => {
  shutLaunchPaintGate();
  let change = (_state: string) => {};
  openLaunchPaintGateInBackground({
    onChange: (listener) => {
      change = listener;
      return () => {};
    },
  });
  const a = socket();
  a.receive(1);
  change("active");
  expect(a.delivered).toEqual([]);
  change("background");
  expect(a.delivered).toEqual([1]);
});

it("delivers the rest when one message's handler throws", () => {
  shutLaunchPaintGate();
  const delivered: Array<number> = [];
  const failing = holdMessagesForLaunch((message: number) => {
    if (message === 1) throw new Error("unreadable");
    delivered.push(message);
  });
  const other = socket();
  failing.receive(1);
  failing.receive(2);
  other.receive(3);
  openLaunchPaintGate();
  expect([delivered, other.delivered]).toEqual([[2], [3]]);
  expect(() => vi.runAllTimers()).toThrow("unreadable");
});
