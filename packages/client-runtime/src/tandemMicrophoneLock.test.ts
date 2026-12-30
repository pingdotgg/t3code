import type { TandemSurfaceEvent } from "@t3tools/contracts/tandemSurface";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { pcmBytes } from "./tandemCallHearing.ts";
import { TandemMicrophone } from "./tandemMicrophone.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A microphone, and the audio and frames that its one call was sent. */
function setup() {
  const said: Array<TandemSurfaceEvent> = [];
  const sent: Array<string> = [];
  let turn: number | null = null;
  const microphone = new TandemMicrophone({
    capture: (next) => (turn = next),
    openSocket: (_, on) => {
      queueMicrotask(() => on.opened());
      return {
        send: (data) => {
          if (typeof data !== "string") return void sent.push(`audio ${data[0]}`);
          const { type, state } = JSON.parse(data) as { type: string; state?: string };
          sent.push(state === undefined ? type : `${type} ${state}`);
        },
        ping: () => {},
        close: () => {},
      };
    },
    emit: (event) => said.push(event),
    chime: () => {},
    hush: () => {},
    problem: () => {},
    changed: () => {},
  });
  return {
    microphone,
    sent,
    speak: (piece: number) => {
      if (turn !== null) microphone.hears(turn, new Uint8Array(pcmBytes(100)).fill(piece));
    },
    capturing: () => turn !== null,
    states: () => said.flatMap((event) => (event.event === "listening" ? [event.state] : [])),
    join: async () => {
      microphone.line({ connect: { callId: "a", endpoint: "wss://relay.test", token: "t" } });
      await Promise.resolve();
      microphone.line({
        callId: "a",
        hello: { type: "hello", protocol: 1, rules: "", listening: "off", bubbles: [] },
      });
    },
  };
}

it("a locked screen closes the microphone, and the call hears nothing until it is unlocked", async () => {
  const { microphone, sent, speak, capturing, states, join } = setup();
  microphone.toggle();
  await join();
  speak(1);
  microphone.screen(true);
  speak(2);
  microphone.toggle();
  microphone.controlKey("pressed");
  microphone.listen(true);
  speak(3);
  expect(capturing()).toBe(false);
  expect(sent).toEqual(["hello", "mic open", "audio 1", "mic closed", "listening off"]);

  sent.length = 0;
  microphone.screen(false);
  speak(4);
  expect(sent).toEqual(["mic open", "listening listening", "audio 4"]);
  expect(states()).toEqual(["listening", "off", "listening"]);
});

it("what waited for a call when the screen locked is never sent", async () => {
  const { microphone, sent, speak, join } = setup();
  microphone.toggle();
  speak(1);
  microphone.screen(true);
  microphone.screen(false);
  speak(2);
  await join();
  expect(sent).toEqual(["hello", "mic open", "audio 2"]);
});

it("it sleeps again after the lock if it slept, and stays off if it was off or only held open", () => {
  const { microphone, states, capturing } = setup();
  const lock = () => {
    microphone.screen(true);
    microphone.screen(false);
  };
  lock();
  expect(states()).toEqual([]);

  microphone.toggle();
  microphone.sleep(true);
  lock();
  expect(states().at(-1)).toBe("sleeping");
  microphone.listen(false);

  microphone.controlKey("pressed");
  lock();
  expect(capturing()).toBe(false);
  microphone.controlKey("pressed");
  microphone.controlKey("hold");
  lock();
  expect(states().at(-1)).toBe("off");
});

it("switched off while the screen is locked, it stays off", () => {
  const { microphone, states } = setup();
  for (const off of [
    () => microphone.listen(false),
    () => microphone.line({ microphone: "off" }),
    () => microphone.end(),
  ]) {
    microphone.toggle();
    microphone.screen(true);
    off();
    microphone.screen(false);
    expect(states().at(-1)).toBe("off");
    expect(microphone.isOn).toBe(false);
  }
});

it("a screen that is locked from the start keeps it off", () => {
  const { microphone, capturing } = setup();
  microphone.screen(true);
  microphone.controlKey("double-press");
  microphone.controlKey("hold");
  expect(capturing()).toBe(false);
});
