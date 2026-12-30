import { TandemCallClientFrame } from "@t3tools/contracts/tandemCall";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { OpenTandemCallSocket } from "./tandemCallConnection.ts";
import { pcmBytes } from "./tandemCallHearing.ts";
import { TandemMicrophone, type TandemMicrophoneFace } from "./tandemMicrophone.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const HELLO: TandemCallClientFrame = {
  type: "hello",
  protocol: 1,
  rules: "",
  listening: "off",
  bubbles: [],
};

/** A microphone whose audio is numbered 100 ms pieces, and the relay's end of its calls. */
function setup() {
  const said: Array<unknown> = [];
  const problems: Array<string | undefined> = [];
  const relays: Array<{
    readonly on: Parameters<OpenTandemCallSocket>[1];
    /** Frames by type, and each audio frame by its number. */
    readonly got: Array<string | number>;
    closed: boolean;
    /** Whether it answers pings. */
    answers: boolean;
  }> = [];
  let turn: number | null = null;
  let face: TandemMicrophoneFace | undefined;
  const microphone = new TandemMicrophone({
    capture: (next) => (turn = next),
    openSocket: ({ endpoint }, on) => {
      if (!URL.canParse(endpoint)) throw new SyntaxError("Invalid URL");
      const relay = { on, got: [] as Array<string | number>, closed: false, answers: true };
      relays.push(relay);
      return {
        send: (data) => {
          if (typeof data !== "string") return void relay.got.push(data[0]!);
          const frame = JSON.parse(data) as TandemCallClientFrame;
          relay.got.push(
            frame.type === "mic" || frame.type === "listening"
              ? `${frame.type} ${frame.state}`
              : frame.type,
          );
        },
        ping: () => {
          if (relay.answers) on.pong();
        },
        close: () => (relay.closed = true),
      };
    },
    emit: (event) => said.push(event),
    chime: () => {},
    hush: () => {},
    problem: (text) => problems.push(text),
    changed: (next) => (face = next),
  });
  const connect = (callId: string) => {
    microphone.line({ connect: { callId, endpoint: "wss://relay.test", token: "t" } });
    const relay = relays.at(-1)!;
    relay.on.opened();
    return relay;
  };
  const join = (callId: string) => {
    const relay = connect(callId);
    microphone.line({ callId, hello: HELLO });
    relay.on.text(JSON.stringify({ type: "ready", protocol: 1, model: "m", speechModel: "s" }));
    return relay;
  };
  return {
    microphone,
    said,
    problems,
    connect,
    join,
    speak: (...pieces: ReadonlyArray<number>) => {
      for (const piece of pieces) {
        vi.advanceTimersByTime(100);
        if (turn !== null) microphone.hears(turn, new Uint8Array(pcmBytes(100)).fill(piece));
      }
    },
    words: (
      relay: (typeof relays)[number],
      rev: number,
      audioMs: number,
      settled: ReadonlyArray<string>,
      tail: ReadonlyArray<string>,
      final = false,
    ) =>
      relay.on.text(
        JSON.stringify({ type: "transcript", rev, keep: 0, settled, tail, audioMs, final }),
      ),
    capturing: () => turn !== null,
    face: () => face,
  };
}

it("what is said before the call joins reaches it, and nothing after the microphone goes off", () => {
  const { microphone, said, connect, speak, capturing } = setup();
  microphone.toggle();
  expect(said).toEqual([
    { event: "listening", state: "listening" },
    { event: "call", state: "wanted" },
  ]);
  speak(1);
  const relay = connect("a");
  expect(said.at(-1)).toEqual({ event: "call", callId: "a", state: "idle" });
  microphone.line({ callId: "a", stay: true });
  speak(2);
  expect(relay.got).toEqual([]);
  microphone.line({ callId: "a", hello: HELLO });
  speak(3);
  expect(relay.got).toEqual(["hello", "mic open", 1, 2, 3]);

  relay.got.length = 0;
  microphone.toggle();
  speak(4);
  microphone.line({ callId: "a", frame: { type: "spoke", text: "Done" } });
  microphone.line({ callId: "a", frame: { type: "screen", summary: "Mail" } });
  expect(capturing()).toBe(false);
  expect(relay.got).toEqual(["mic closed", "listening off"]);

  relay.got.length = 0;
  microphone.toggle();
  speak(5);
  expect(relay.got).toEqual(["mic open", "listening listening", "screen", 5]);
});

it("a dropped call's words are finished, and the next call hears what came after them", () => {
  const { microphone, said, join, speak, words, problems } = setup();
  microphone.toggle();
  const first = join("a");
  speak(1, 2, 3);
  words(first, 4, 200, ["open"], ["my"]);
  said.length = 0;
  first.on.closed(1006);
  expect(said).toEqual([
    {
      event: "utterance",
      id: "a:1",
      text: "open my",
      call: { callId: "a", rev: 4, settled: 1, audioMs: 200 },
      // The call had been sent 100 ms more than these words cover.
      quietMs: 100,
    },
    { event: "call", callId: "a", state: "ended", reason: "dropped" },
  ]);
  speak(4);
  expect(join("b").got).toEqual(["hello", "mic open", 3, 4]);
  expect(problems).toEqual([]);
});

it("the microphone goes off when nobody can hear, but not while Tandem sleeps", () => {
  const { microphone, problems, join, speak, capturing, connect } = setup();
  microphone.toggle();
  microphone.line({ refused: "busy" });
  expect(capturing()).toBe(false);
  expect(problems).toHaveLength(1);

  // A connection that never takes the microphone.
  microphone.toggle();
  connect("a");
  vi.advanceTimersByTime(30_000);
  expect(capturing()).toBe(false);
  expect(problems).toHaveLength(2);

  microphone.toggle();
  const relay = join("b");
  microphone.sleep(true);
  relay.on.closed(4503);
  microphone.line({ refused: "offline" });
  speak(1);
  vi.advanceTimersByTime(60_000);
  expect(capturing()).toBe(true);
  expect(problems).toHaveLength(2);
  // What the room said meanwhile is for nobody.
  expect(join("c").got).toEqual(["hello", "mic open"]);
});

it("a held key is heard from its press, and the microphone goes off after the last words", () => {
  const { microphone, said, join, speak, words, capturing, problems } = setup();
  microphone.controlKey("pressed");
  speak(1);
  microphone.controlKey("abandoned");
  expect(said).toEqual([]);
  expect(capturing()).toBe(false);

  microphone.controlKey("pressed");
  speak(2);
  microphone.controlKey("hold");
  speak(3);
  microphone.controlKey("hold-ended");
  speak(4);
  expect(capturing()).toBe(false);
  const relay = join("a");
  expect(relay.got).toEqual(["hello", "mic open", 2, 3, "mic closed"]);
  // No audio follows a closed microphone, so the wait for the words counts too.
  vi.advanceTimersByTime(800);
  words(relay, 1, 200, ["Stop"], [], true);
  expect(said.slice(-2)).toMatchObject([
    { event: "utterance", text: "Stop", quietMs: 900 },
    { event: "listening", state: "off" },
  ]);

  // The last words never come.
  microphone.controlKey("pressed");
  microphone.controlKey("hold");
  microphone.controlKey("hold-ended");
  vi.advanceTimersByTime(10_000);
  expect(microphone.isOn).toBe(false);
  expect(relay.closed).toBe(true);
  expect(problems).toHaveLength(1);
});

it("words are as old as the audio they were heard in", () => {
  const { microphone, said, join, speak, words } = setup();
  const ages = () =>
    said.flatMap((event) =>
      "quietMs" in (event as object) ? [(event as { quietMs: number }).quietMs] : [],
    );
  microphone.toggle();
  speak(1, 2);
  vi.advanceTimersByTime(50);
  const relay = join("a");
  // Heard before the call had it.
  words(relay, 1, 100, [], ["email"]);
  expect(ages()).toEqual([150]);
  vi.setSystemTime(0);
  words(relay, 2, 200, [], ["email", "Sam"]);
  expect(ages().at(-1)).toBe(50);

  // Turned off and on again, with new audio on its way before the last words of the old.
  microphone.toggle();
  vi.advanceTimersByTime(2_000);
  microphone.toggle();
  speak(3);
  words(relay, 3, 200, ["email", "Sam"], ["Rivers"]);
  expect(ages().at(-1)).toBe(2_150);
  // The same words once more, now that the call has heard further.
  words(relay, 4, 300, ["email", "Sam", "Rivers."], []);
  expect(ages().at(-1)).toBe(2_150);
});

it("the pill says who hears the user", () => {
  const { microphone, join, speak, face } = setup();
  microphone.toggle();
  expect(face()).toMatchObject({ listening: true, connecting: true, onCall: false });
  join("a");
  speak(40);
  expect(face()).toEqual({
    listening: true,
    sleeping: false,
    connecting: false,
    hearing: true,
    onCall: true,
  });
  microphone.end();
  expect(face()).toMatchObject({ listening: false, hearing: false, onCall: false });
});

it("what the session decides reaches an open microphone, and never opens one", () => {
  const { microphone, join, capturing } = setup();
  microphone.line({ microphone: "listening" });
  expect(capturing()).toBe(false);
  microphone.toggle();
  const relay = join("a");
  microphone.line({ microphone: "sleeping" });
  expect(relay.got.at(-1)).toBe("listening sleeping");
  microphone.line({ microphone: "off" });
  expect(capturing()).toBe(false);
  expect(relay.got.slice(-2)).toEqual(["mic closed", "listening off"]);
});

it("a connection that goes quiet counts as dropped, and the next call hears the rest", () => {
  const { microphone, said, join, speak, words, problems, capturing } = setup();
  microphone.toggle();
  const first = join("a");
  words(first, 1, 0, [], []);
  first.answers = false;
  speak(1);
  vi.advanceTimersByTime(10_000);
  expect(said.at(-1)).toEqual({ event: "call", callId: "a", state: "ended", reason: "dropped" });
  speak(2);
  expect(join("b").got).toEqual(["hello", "mic open", 1, 2]);
  expect(capturing()).toBe(true);
  expect(problems).toEqual([]);
});

it("what was heard under one account never reaches a call under another", () => {
  const { microphone, said, join, speak, words, problems, capturing } = setup();
  microphone.toggle();
  speak(1);
  microphone.line({ accountChanged: true });
  speak(2);
  const relay = join("a");
  expect(relay.got).toEqual(["hello", "mic open", 2]);
  words(relay, 1, 100, [], ["email"]);
  expect(said.at(-1)).not.toHaveProperty("otherAccount", true);
  // Also when the server had already forgotten the call.
  microphone.line({ accountChanged: true });
  // The words the call had are still wanted, but not by the new account's call.
  expect(
    said.filter((event) => (event as { text?: string }).text === "email").at(-1),
  ).toMatchObject({ event: "utterance", otherAccount: true });
  speak(3);
  expect(relay.closed).toBe(true);
  expect(relay.got).toHaveLength(3);
  expect(capturing()).toBe(false);
  expect(problems).toHaveLength(1);
});

it("a helper that ended takes the call and the microphone with it, and says so", () => {
  const { microphone, said, join, speak, problems, capturing } = setup();
  microphone.controlKey("pressed");
  microphone.helperGone();
  expect(capturing()).toBe(false);
  expect(problems).toEqual([]);
  microphone.toggle();
  const relay = join("a");
  microphone.helperGone();
  speak(1);
  expect(relay.closed).toBe(true);
  expect(relay.got).toEqual(["hello", "mic open"]);
  expect(said.at(-1)).toEqual({ event: "listening", state: "off" });
  expect(problems).toHaveLength(1);
});

it("a call whose address can't be opened ends like any other", async () => {
  const { microphone, said } = setup();
  microphone.toggle();
  microphone.line({ connect: { callId: "a", endpoint: "not an address", token: "t" } });
  await Promise.resolve();
  expect(said.at(-1)).toEqual({ event: "call", callId: "a", state: "ended", reason: "dropped" });
});
