import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  holdMessagesForLaunch,
  holdSocketForLaunch,
  LAUNCH_PAINT_LIMIT_MS,
  openLaunchPaintGate,
  openLaunchPaintGateInBackground,
  shutLaunchPaintGate,
  markLaunchRowsCommitted,
  whenLaunchRowsCommitted,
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
  await whenLaunchRowsCommitted();
});

it("holds each socket's messages in order until the first frame, then no more", () => {
  shutLaunchPaintGate();
  const [a, b] = [socket(), socket()];
  for (const message of [1, 2, 3]) a.receive(message);
  b.receive(4);
  expect([a.delivered, b.delivered]).toEqual([[], []]);

  // A socket that closes gives up its own messages only.
  b.flush();
  expect([a.delivered, b.delivered]).toEqual([[], [4]]);

  openLaunchPaintGate();
  a.receive(5);
  expect([a.delivered, b.delivered]).toEqual([[1, 2, 3, 5], [4]]);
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

it("lets other work start once the rows are committed, or when there are none", async () => {
  for (const begin of [markLaunchRowsCommitted, openLaunchPaintGate]) {
    shutLaunchPaintGate();
    const a = socket();
    a.receive(1);
    const started = vi.fn();
    void whenLaunchRowsCommitted().then(started);
    await Promise.resolve();
    expect(started).not.toHaveBeenCalled();
    begin();
    await whenLaunchRowsCommitted();
    expect(started).toHaveBeenCalledOnce();
    expect(a.delivered).toEqual(begin === markLaunchRowsCommitted ? [] : [1]);
  }
});

it("rebuilds what reads every machine once for all held messages", () => {
  const registry = AtomRegistry.make();
  const machines = [1, 2, 3].map(() => Atom.make(0));
  const builds = vi.fn();
  const all = Atom.make((get) => {
    builds();
    return machines.map((machine) => get(machine));
  });
  registry.mount(all);
  shutLaunchPaintGate();
  for (const machine of machines) {
    holdMessagesForLaunch((value: number) => registry.set(machine, value)).receive(7);
  }
  builds.mockClear();
  openLaunchPaintGate();
  expect(registry.get(all)).toEqual([7, 7, 7]);
  expect(builds).toHaveBeenCalledOnce();
});

it("delivers the message that finds the gate past its limit, also when a reader throws", () => {
  const registry = AtomRegistry.make();
  const source = Atom.make(0);
  registry.subscribe(source, () => {
    throw new Error("reader");
  });
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["performance"] });
  shutLaunchPaintGate();
  const delivered: Array<number> = [];
  const { receive } = holdMessagesForLaunch((value: number) => {
    delivered.push(value);
    if (value === 1) registry.set(source, value);
  });
  receive(1);
  vi.advanceTimersByTime(LAUNCH_PAINT_LIMIT_MS);
  const report = vi.spyOn(globalThis, "setTimeout").mockReturnValue(0 as never);
  receive(2);
  expect(delivered).toEqual([1, 2]);
  expect(report).toHaveBeenCalledOnce();
  report.mockRestore();
});
