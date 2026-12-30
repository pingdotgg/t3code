import { TandemCallClientFrame } from "@t3tools/contracts/tandemCall";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { OpenTandemCallSocket } from "./tandemCallConnection.ts";
import { pcmBytes, pcmMs, TandemCallWords } from "./tandemCallHearing.ts";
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
  const problems: Array<unknown> = [];
  /** What this PC was given to hear: each piece by its number, and where a stream ended. */
  const heardHere: Array<number | string> = [];
  /** How much of each piece that was. */
  const heardMs: number[] = [];
  let stream = 0;
  /** How much of it there is. */
  let streamMs = 0;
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
    emit: (event) => {
      if (event.event === "local-audio") {
        if (stream !== event.stream) streamMs = 0;
        stream = event.stream;
        heardMs[heardHere.length] = pcmMs(event.pcm.length);
        streamMs += pcmMs(event.pcm.length);
        heardHere.push(event.pcm[0]!);
      } else if (event.event === "local-end") {
        heardHere.push(event.finish ? "finish" : "drop");
      } else said.push(event);
    },
    chime: () => {},
    hush: () => {},
    problem: (what) => problems.push(what),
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
    heardHere,
    heardMs,
    /** The words of the newest stream so far, or once it is done, in the first `audioMs` of it. */
    hear: (text: string, done = false, audioMs = streamMs) =>
      microphone.localWords(stream, text, done, audioMs),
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
      /** Where each word began and ended. */
      times?: ReadonlyArray<readonly [number, number]>,
    ) =>
      relay.on.text(
        JSON.stringify({
          type: "transcript",
          rev,
          keep: 0,
          settled,
          tail,
          audioMs,
          final,
          ...(times && { starts: times.map(([at]) => at), ends: times.map(([, at]) => at) }),
        }),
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

it("the microphone goes off when nobody can hear, and asleep it is open only for a call", () => {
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
  vi.advanceTimersByTime(60_000);
  expect(capturing()).toBe(false);
  expect(problems).toHaveLength(2);
  // There again to hear the user come back, once the call can.
  const slow = connect("c");
  microphone.line({ callId: "c", hello: HELLO });
  expect(capturing()).toBe(false);
  slow.on.closed(1006);
  const next = join("d");
  expect(capturing()).toBe(true);
  speak(1);
  expect(next.got).toEqual(["hello", "mic open", 1]);
  next.on.closed(1006);
  expect(capturing()).toBe(false);
  microphone.sleep(false);
  expect(capturing()).toBe(true);
  // Off, no call opens it.
  microphone.toggle();
  join("e");
  expect(capturing()).toBe(false);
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

/** Piece 1 is quiet, and the later ones are speech. */
const QUIET = [1, 1, 1, 1, 1, 1, 1, 1];

it("without a call this PC hears, and the microphone stays on however the call is refused", () => {
  const { microphone, said, speak, heardHere, hear, problems, capturing, face } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  microphone.line({ refused: "busy" });
  speak(...QUIET, 60, 61);
  // The start of a word is quieter than the rest of it, and silence is not worth hearing.
  expect(heardHere).toEqual([1, 1, 1, 1, 1, 1, 60, 61]);
  hear("Open the");
  hear("Open the");
  speak(...QUIET);
  expect(heardHere.at(-1)).toBe("finish");
  // Its words end in the middle of a sentence, so the rest belongs to it.
  speak(70);
  microphone.localWords(1, "Open the.", true, 1_400);
  hear("mail");
  speak(...QUIET);
  hear("mail for Sam", true);
  expect(said.slice(2)).toEqual([
    { event: "transcript", id: "pc:1", text: "Open the", quietMs: 0 },
    // As old as they are, whatever is being said by the time they come.
    { event: "transcript", id: "pc:1", text: "Open the.", quietMs: 900 },
    { event: "transcript", id: "pc:1", text: "Open the. mail", quietMs: 0 },
    { event: "utterance", id: "pc:1", text: "Open the. mail for Sam", quietMs: 800 },
  ]);
  vi.advanceTimersByTime(60_000);
  expect(capturing()).toBe(true);
  expect(problems).toEqual([]);
  expect(face()).toMatchObject({ connecting: false, onCall: false });

  // The model went away, and there is still no call.
  microphone.localHearing(false);
  expect(capturing()).toBe(false);
  expect(problems).toHaveLength(1);
});

it("the call takes over in a pause, and this PC hears what it hadn't finished again", () => {
  const { microphone, said, speak, heardHere, hear, connect, words } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  speak(60);
  const relay = connect("a");
  const offers = () => said.filter((event) => (event as { state?: string }).state === "idle");
  expect(offers()).toHaveLength(0);
  speak(...QUIET);
  hear("Wait.", true);
  speak(1);
  expect(offers()).toHaveLength(1);
  // Too late: the user speaks again.
  speak(61);
  microphone.line({ callId: "a", hello: HELLO });
  expect(relay.got).toEqual([]);
  speak(...QUIET);
  hear("Go ahead.", true);
  speak(1);
  expect(offers()).toHaveLength(2);
  microphone.line({ callId: "a", hello: HELLO });
  heardHere.length = 0;
  relay.got.splice(0, 2);
  const before = relay.got.length;
  speak(62, 63, 64, 65);
  expect(heardHere).toEqual([]);
  words(relay, 1, before * 100 + 100, [], ["Open"]);
  words(relay, 2, before * 100 + 300, ["Open"], ["my", "male"]);

  said.length = 0;
  relay.on.closed(1006);
  // All of it again, whatever was settled.
  expect(heardHere.slice(-4)).toEqual([62, 63, 64, 65]);
  // Until this PC is where the call was, less would look like a correction.
  hear("Open", false, 200);
  speak(66);
  expect(said).toEqual([{ event: "call", callId: "a", state: "ended", reason: "dropped" }]);
  hear("Open my mail");
  speak(...QUIET);
  hear("Open my mail now.", true);
  expect(said.slice(1)).toEqual([
    { event: "transcript", id: "a:1", text: "Open my mail", quietMs: 0 },
    { event: "utterance", id: "a:1", text: "Open my mail now.", quietMs: 800 },
  ]);
});

it("asleep or off, this PC hears nothing", () => {
  const { microphone, said, speak, heardHere, hear } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  speak(60);
  microphone.sleep(true);
  hear("Private", true);
  speak(61);
  expect(heardHere).toEqual([60, "drop"]);
  expect(said).not.toContainEqual(expect.objectContaining({ event: "transcript" }));
  microphone.sleep(false);
  speak(62);
  expect(heardHere).toEqual([60, "drop", 62]);

  // What was said before it went off still counts, as on the call.
  microphone.toggle();
  speak(63);
  hear("Stop.", true);
  expect(heardHere).toEqual([60, "drop", 62, "finish"]);
  expect(said.at(-1)).toEqual({
    event: "utterance",
    id: "pc:2",
    text: "Stop.",
    quietMs: 100,
  });
  microphone.end();
  speak(64);
  expect(heardHere).toHaveLength(4);
});

it("a held key is heard here from its press, and the microphone goes off after the last words", () => {
  const { microphone, said, speak, heardHere, hear, capturing, connect } = setup();
  microphone.localHearing(true);
  microphone.controlKey("pressed");
  speak(60);
  expect(heardHere).toEqual([]);
  microphone.controlKey("hold");
  speak(61);
  microphone.controlKey("hold-ended");
  expect(capturing()).toBe(false);
  expect(heardHere).toEqual([60, 61, "finish"]);
  vi.advanceTimersByTime(900);
  hear("Stop.", true);
  expect(said.slice(-2)).toEqual([
    { event: "utterance", id: "pc:1", text: "Stop.", quietMs: 900 },
    { event: "listening", state: "off" },
  ]);

  // Nothing was said, and the open connection is asked first.
  connect("a");
  microphone.controlKey("pressed");
  microphone.controlKey("hold");
  microphone.controlKey("hold-ended");
  expect(said.at(-1)).toEqual({ event: "call", callId: "a", state: "idle" });
  microphone.line({ callId: "a", stay: true });
  expect(said.at(-1)).toEqual({ event: "listening", state: "off" });
});

it("told to listen for its name while it is off, it is open only for a call", () => {
  const { microphone, connect, join, capturing } = setup();
  microphone.listen(true, true);
  expect(microphone.isOn).toBe(true);
  expect(capturing()).toBe(false);
  connect("a");
  expect(capturing()).toBe(false);
  join("b");
  expect(capturing()).toBe(true);
});

it("a key held again before the last words are in is heard, and the pill shows what the microphone does", () => {
  const { microphone, said, join, speak, words, face, capturing, heardHere, hear, problems } =
    setup();
  const hold = (...pieces: ReadonlyArray<number>) => {
    microphone.controlKey("pressed");
    speak(...pieces);
    microphone.controlKey("hold");
    expect(face()).toMatchObject({ listening: true });
    microphone.controlKey("hold-ended");
    expect(face()).toMatchObject({ listening: false, connecting: false, onCall: false });
    expect(capturing()).toBe(false);
  };
  // Nobody has heard the first yet.
  hold(1);
  hold(2);
  const relay = join("a");
  expect(relay.got).toEqual(["hello", "mic open", 1, 2, "mic closed"]);
  hold(3);
  expect(relay.got.slice(5)).toEqual(["mic open", 3, "mic closed"]);
  // The last words come while the key is down.
  microphone.controlKey("pressed");
  speak(4);
  words(relay, 1, 300, ["Stop"], [], true);
  expect(said.at(-1)).toEqual({ event: "listening", state: "off" });
  speak(5);
  microphone.controlKey("hold");
  expect(relay.got.slice(-3)).toEqual(["listening listening", 4, 5]);
  microphone.controlKey("hold-ended");
  words(relay, 2, 500, ["Stop", "it"], [], true);
  expect(said.at(-1)).toEqual({ event: "listening", state: "off" });
  relay.on.closed(1006);

  microphone.localHearing(true);
  hold(60);
  hold(61);
  expect(heardHere).toEqual([60, "finish", 61, "finish"]);
  // And turned on for good instead.
  microphone.toggle();
  expect(face()).toMatchObject({ listening: true });
  microphone.localWords(1, "Open", true, 100);
  hear("Mail", true);
  vi.advanceTimersByTime(10_000);
  expect(capturing()).toBe(true);
  microphone.toggle();

  // The words never come, which no download would change.
  expect(problems).toEqual([]);
  hold(62);
  vi.advanceTimersByTime(10_000);
  expect(problems).toEqual([{ needsModel: false }]);
});

it("words heard here are as old as their own sound", () => {
  const { microphone, said, speak, hear } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  speak(60, 61, 62, 63, 64, 65, 66, 67);
  hear("Open", false, 300);
  expect(said.at(-1)).toMatchObject({ text: "Open", quietMs: 500 });
  speak(68, 1, 1, 1);
  // Nothing was said in the quiet at the end.
  hear("Open mail", false, 1_200);
  expect(said.at(-1)).toMatchObject({ text: "Open mail", quietMs: 300 });
  speak(70);
  hear("Open mail.");
  expect(said.at(-1)).toMatchObject({ text: "Open mail.", quietMs: 400 });
});

it("words heard here that were taken back are gone", () => {
  const { microphone, said, speak, hear } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  speak(60);
  hear("Delete it");
  speak(...QUIET);
  hear("", true);
  expect(said.at(-1)).toMatchObject({ event: "transcript", id: "pc:1", text: "" });
});

it("what this PC heard before the account changed is marked, however late its words come", () => {
  const { microphone, said, join, speak, hear } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  // The call had no words for it yet.
  join("a");
  speak(60);
  microphone.line({ accountChanged: true });
  speak(...QUIET);
  hear("Email Sam.", true);
  expect(said.at(-1)).toMatchObject({ event: "utterance", id: "pc:1", otherAccount: true });
  // This PC was hearing it.
  speak(61);
  microphone.line({ accountChanged: true });
  speak(...QUIET);
  hear("Email Kim.", true);
  expect(said.at(-1)).toMatchObject({ event: "utterance", id: "pc:2", otherAccount: true });
  speak(62, ...QUIET);
  hear("Open Mail.", true);
  expect(said.at(-1)).toMatchObject({ event: "utterance", id: "pc:3" });
  expect(said.at(-1)).not.toHaveProperty("otherAccount");
});

/** The same numbers in every run. */
const randomFrom = (seed: number) => () => {
  seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
  return (seed >>> 8) / 2 ** 24;
};

/** How often and by how much the cluster's times were off when it was measured, in ms. */
const MEASURED = {
  starts: { early: [0.51, 50, 150, 190], late: [0.2, 80, 400, 1_600] },
  ends: { early: [0.61, 110, 210, 510], late: [0.35, 60, 390, 430] },
} as const;

it.each(["exact", "measured", "without gaps", "none"] as const)(
  "wherever a call drops, no word it told is lost, repeated or mixed with this PC's (its times: %s)",
  (times) => {
    let clipped = 0;
    for (let run = 0; run < 1_000; run += 1) {
      const random = randomFrom(run);
      const pick = <T>(...values: ReadonlyArray<T>) =>
        values[Math.floor(random() * values.length)]!;
      // When each word is said, in 100 ms pieces. The call writes the third as "w3" and this PC as "W3".
      const said: Array<{ word: number; from: number; to: number }> = [];
      for (let word = 0, at = pick(0, 1, 5); word < 8; word += 1) {
        const from = at + pick(0, 0, 0, 1, 2, 4, 7, 12, 20);
        at = from + pick(2, 3, 5, 8);
        said.push({ word, from, to: at });
      }
      const length = said.at(-1)!.to + 20;
      const dropAt = 1 + Math.floor(random() * (length - 1));
      const phase = pick(0, 1, 2);
      // A word is told before all of it was said, at the next read, or a read later.
      const toldAfter = ({ from, to }: (typeof said)[number]) =>
        ({ early: Math.min(to, from + 2), next: to, late: to + 3 })[tells];
      const tells = pick("early", "next", "late");
      const missesEvery = pick(Infinity, 4, 1);
      const missed = (word: number) => (word + run) % missesEvery === 0;

      const { microphone, said: events, join, speak, heardHere, heardMs } = setup();
      microphone.localHearing(true);
      microphone.toggle();
      const relay = join("a");

      // The call reads it again every 300 ms, and what two more reads leave alone is settled.
      let settled = 0;
      let toldByCall = 0;
      let readUntil = 0;
      const reads = [0, 0];
      const callHears = (pieces: number) => {
        toldByCall = said.filter((one) => toldAfter(one) <= pieces).length;
        readUntil = pieces;
        const keep = settled;
        settled = Math.max(settled, Math.min(toldByCall, ...reads.slice(-2)));
        // It can also finish at once, in the middle of a word or with the next one begun.
        if (random() < 0.15) settled = toldByCall;
        reads.push(toldByCall);
        const added = said.slice(keep, toldByCall);
        const off = (edge: keyof typeof MEASURED) => {
          if (times !== "measured") return 0;
          const { early, late } = MEASURED[edge];
          const which = random();
          if (which >= early[0] + late[0]) return 0;
          const [, half, most, all] = which < early[0] ? early : late;
          const at = random();
          const [from, to, part] =
            at < 0.5
              ? [0, half, at * 2]
              : at < 0.95
                ? [half, most, (at - 0.5) / 0.45]
                : [most, all, (at - 0.95) * 20];
          return Math.round(from + (to - from) * part) * (which < early[0] ? -1 : 1);
        };
        const before = (word: number) => (word === 0 ? 0 : said[word - 1]!.to);
        const starts = added.map(({ word, from }) =>
          Math.max(0, (times === "without gaps" ? before(word) : from) * 100 + off("starts")),
        );
        // It takes a word to last 240 ms from its last piece on, or until the next one.
        const ends = added.map(({ to }, at) =>
          times === "measured"
            ? Math.min(
                Math.max(to * 100 + off("ends"), starts[at]! + 240),
                starts[at + 1] ?? Infinity,
              )
            : Math.min(to * 100, pieces * 100),
        );
        relay.on.text(
          JSON.stringify({
            type: "transcript",
            rev: reads.length,
            keep,
            settled: added.slice(0, settled - keep).map(({ word }) => `w${word}`),
            tail: added.slice(settled - keep).map(({ word }) => `w${word}`),
            audioMs: pieces * 100,
            ...(times === "none" ? {} : { starts, ends }),
          }),
        );
      };

      // This PC can't tell a word that misses less than its times are off by. Of others it hears a part.
      let stream: Array<{ word: number; ms: number }> = [];
      let taken = 0;
      let streams = 0;
      const tell = (done: boolean) => {
        const inTime = done ? stream : stream.slice(0, -5);
        const text = said
          .flatMap(({ word, from, to }) => {
            const heard = inTime.filter((piece) => piece.word === word);
            const ms = heard.reduce((sum, piece) => sum + piece.ms, 0);
            if (ms <= 80) return [];
            if (ms >= (to - from) * 100 - 80) return missed(word) ? [] : [`W${word}`];
            return done || inTime.at(-1)!.word !== word ? [`part${word}`] : [];
          })
          .join(" ");
        const audioMs = inTime.reduce((sum, { ms }) => sum + ms, 0);
        microphone.localWords(streams, text, done, audioMs);
      };
      const pcHears = () => {
        for (; taken < heardHere.length; taken += 1) {
          const piece = heardHere[taken]!;
          if (stream.length === 0) streams += 1;
          if (typeof piece === "number") stream.push({ word: piece - 12, ms: heardMs[taken]! });
          else {
            tell(true);
            stream = [];
          }
        }
        if (stream.length > 0) tell(false);
      };

      for (let at = 0; at < length; at += 1) {
        speak((said.find(({ from, to }) => from <= at && at < to)?.word ?? -12) + 12);
        if (at < dropAt && at % 3 === phase) callHears(at + 1);
        if (at === dropAt) relay.on.closed(1006);
        pcHears();
      }
      microphone.toggle();
      pcHears();

      const told = new Map<string, string>();
      const texts: string[] = [];
      for (const event of events as ReadonlyArray<{ event: string; id: string; text: string }>) {
        if (event.event === "utterance") texts.push(event.text);
        if (event.event !== "utterance" && event.event !== "transcript") continue;
        told.set(event.id, event.text);
      }
      const where = `run ${run}, told ${tells} until ${toldByCall}, drop at ${dropAt} of ${JSON.stringify(said)}: ${texts.join(" | ")}`;
      expect([...told.values()].filter(Boolean).toSorted(), where).toEqual(texts.toSorted());
      for (const text of texts) expect(text, where).toMatch(/^(w\d+ ?)+$|^((W|part)\d+ ?)+$/);
      const all = texts.flatMap((text) => text.split(" "));
      const whole = all.filter((word) => !word.startsWith("part")).map((word) => +word.slice(1));
      expect(whole, where).toEqual(
        said.map(({ word }) => word).filter((word) => whole.includes(word)),
      );
      // Without exact times this PC can go on from inside the next word, which the call hadn't told.
      const isCut = ({ word, from }: (typeof said)[number]) =>
        (times === "none" || times === "measured") && word >= toldByCall && from < readUntil;
      if (times === "measured") {
        clipped += said.filter(
          ({ word }) => word < toldByCall && !missed(word) && !whole.includes(word),
        ).length;
        continue;
      }
      for (const one of said) {
        if (!missed(one.word) && !isCut(one)) expect(whole, where).toContain(one.word);
      }
      // The rest of a word that was told while it was being said can't be known for that.
      for (const part of all.filter((word) => word.startsWith("part"))) {
        const one = said[+part.slice(4)]!;
        if (!isCut(one)) expect(all, where).toContain(`w${one.word}`);
      }
    }
    // Times that are off can show a gap where there is none.
    expect(clipped).toBeLessThanOrEqual(1);
  },
);

it("what the call had finished isn't heard again when this PC writes it differently", () => {
  const { microphone, said, join, speak, words, heardHere, hear } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  const relay = join("a");
  speak(60, 61, 62, ...QUIET);
  words(relay, 1, 300, [], ["add", "3", "rows"]);
  words(relay, 2, 1_100, ["add", "3", "rows."], []);
  speak(70);
  const times = [100, 200, 300, 1_200].map((to) => [to - 100, to] as const);
  words(relay, 3, 1_200, ["add", "3", "rows.", "don't"], ["send"], false, [
    ...times,
    [1_200, 1_200],
  ]);
  relay.on.closed(1006);
  expect(heardHere.filter((piece) => Number(piece) >= 60)).toEqual([70]);
  speak(71, ...QUIET);
  hear("Don't send it.", true);
  expect(said.filter((event) => (event as { event: string }).event === "utterance")).toEqual([
    expect.objectContaining({ id: "a:1", text: "add 3 rows." }),
    expect.objectContaining({ id: "a:2", text: "Don't send it." }),
  ]);
});

it("an utterance whose sound is partly gone keeps the call's words, and what follows is another", () => {
  const { microphone, said, join, speak, words, heardHere, hear } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  const relay = join("a");
  speak(60, 61);
  words(relay, 1, 200, [], ["delete", "the"]);
  microphone.sleep(true);
  microphone.sleep(false);
  speak(62, 1, 63);
  words(relay, 2, 300, [], ["delete", "the", "line"]);
  relay.on.closed(1006);
  expect(heardHere).toEqual([1, 63]);
  expect(said).toContainEqual(
    expect.objectContaining({ event: "utterance", id: "a:1", text: "delete the line" }),
  );
  speak(...QUIET);
  hear("Wait.", true);
  expect(said.at(-1)).toMatchObject({ event: "utterance", id: "pc:1", text: "Wait." });
});

it("a long utterance is heard again as one, and what follows its pause is another", () => {
  const { microphone, said, join, speak, words, heardHere, hear } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  const relay = join("a");
  speak(60, 60, 60);
  words(relay, 1, 300, [], ["long"]);
  speak(...Array.from({ length: 107 }, () => 60));
  words(relay, 2, 11_000, [], ["long", "story"]);
  speak(...QUIET, 61);
  relay.on.closed(1006);
  expect(heardHere.filter((piece) => typeof piece === "string")).toEqual(["finish"]);
  microphone.localWords(1, "Long story.", true, 11_600);
  speak(...QUIET);
  hear("Wait.", true);
  expect(said.slice(-2)).toEqual([
    expect.objectContaining({ event: "utterance", id: "a:1", text: "Long story." }),
    expect.objectContaining({ event: "utterance", id: "pc:1", text: "Wait." }),
  ]);
});

it("words told right after a finished utterance stand when this PC can't show where they begin", () => {
  const { microphone, said, join, speak, words, heardHere, hear } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  const relay = join("a");
  // "Archive it don't delete it now", without a pause.
  speak(60, 60, 61, 62, 62);
  words(relay, 1, 500, ["Archive it"], [], false, [[0, 200]]);
  const until = [
    [0, 200],
    [200, 300],
    [300, 450],
  ] as const;
  words(relay, 2, 500, ["Archive it"], ["don't", "delete it"], false, until);
  speak(63);
  relay.on.closed(1006);
  expect(heardHere).toEqual([62, 63]);
  speak(...QUIET);
  hear("Now.", true);
  expect(said.filter((event) => (event as { event: string }).event === "utterance")).toEqual([
    expect.objectContaining({ id: "a:1", text: "Archive it" }),
    expect.objectContaining({ id: "a:2", text: "don't delete it" }),
    expect.objectContaining({ id: "pc:1", text: "Now." }),
  ]);
});

it("an unfinished utterance is heard again from the middle of the gap before it, if that is sure", () => {
  const fromMs = (beginsMs: number, isSettled = true) => {
    const words = new TandemCallWords("a");
    const at = { starts: [0], ends: [1_000] };
    words.take({ keep: 0, settled: ["Stop"], tail: [], audioMs: 1_000, ...at });
    const next = { starts: [beginsMs, beginsMs + 200], ends: [beginsMs + 200, beginsMs + 400] };
    const [settled, tail] = isSettled ? [["send"], ["it"]] : [[], ["send", "it"]];
    words.take({ keep: 1, settled, tail, audioMs: 5_000, ...next });
    return words.unfinishedFromMs(500);
  };
  expect(fromMs(1_300)).toBe(1_150);
  expect(fromMs(3_000)).toBe(1_400);
  expect(fromMs(1_230)).toBeUndefined();
  expect(fromMs(3_000, false)).toBeUndefined();
});

it("times that can't be right don't count, and a fraction of a millisecond does", () => {
  const until = (starts: number[], ends: number[], startedMs = 0) => {
    const words = new TandemCallWords("a");
    const first = { starts: [startedMs], ends: [startedMs + 200] };
    words.take({ keep: 0, settled: ["Stop"], tail: [], audioMs: 1_000, ...first });
    words.take({ keep: 1, settled: ["send", "it"], tail: [], audioMs: 1_000, starts, ends });
    return [words.finishedMs, words.untoldFromMs];
  };
  expect(until([300, 500], [500, 700])).toEqual([700, 700]);
  expect(until([300.5, 500.5], [500.5, 700.5])).toEqual([700, 700]);
  // None is sure, so all the call heard counts as told.
  expect(until([300, 500], [500, 100])).toEqual([0, 1_000]);
  expect(until([500, 300], [600, 700])).toEqual([0, 1_000]);
  expect(until([300, 500], [500, 400])).toEqual([0, 1_000]);
  expect(until([300, 500], [500, 700], 600)).toEqual([0, 1_000]);
  expect(until([300, 500], [500, 5_000])).toEqual([0, 1_000]);
});

it("a transcript with a fraction in its times is heard", () => {
  const { microphone, said, join, speak, words } = setup();
  microphone.toggle();
  const relay = join("a");
  speak(1, 2);
  words(relay, 1, 200, ["Stop."], [], true, [[0, 100.5]]);
  expect(said.at(-1)).toMatchObject({ event: "utterance", text: "Stop." });
});

it("the call's words are finished when this PC can't hear them again after all", () => {
  const { microphone, said, join, speak, words } = setup();
  microphone.localHearing(true);
  microphone.toggle();
  const relay = join("a");
  speak(60, 61);
  words(relay, 1, 200, [], ["delete", "that"]);
  speak(...QUIET, 62);
  relay.on.closed(1006);
  expect(said.at(-1)).toMatchObject({ event: "call", state: "ended" });
  microphone.localHearing(false);
  expect(said).toContainEqual(
    expect.objectContaining({ event: "utterance", id: "a:1", text: "delete that" }),
  );
});

it.each([
  ["held", "the session"],
  ["let go", "the session"],
  ["held", "an agent"],
  ["let go", "an agent"],
])("a key that is %s and told to sleep by %s turns the microphone off", (key, by) => {
  const { microphone, said, join, speak, face, capturing } = setup();
  microphone.localHearing(true);
  microphone.controlKey("pressed");
  speak(60);
  microphone.controlKey("hold");
  if (key === "held") join("a");
  else microphone.controlKey("hold-ended");
  said.length = 0;
  if (by === "an agent") microphone.listen(true, true);
  else microphone.line({ microphone: "sleeping" });
  expect(said).toEqual([{ event: "listening", state: "off" }]);
  expect(face()).toMatchObject({ listening: false });
  microphone.controlKey("hold-ended");
  join("b");
  expect(capturing()).toBe(false);
  expect(microphone.isOn).toBe(false);
});

it("what waited for a call when the account changed is heard here, and marked", () => {
  const { microphone, said, speak, hear, connect } = setup();
  microphone.toggle();
  speak(60);
  connect("a");
  microphone.localHearing(true);
  microphone.line({ accountChanged: true });
  speak(...QUIET);
  hear("Email Sam.", true);
  expect(said.at(-1)).toMatchObject({ event: "utterance", text: "Email Sam.", otherAccount: true });
});

it.each(["off", "sleeping"] as const)(
  "a word said again after the microphone was %s is another one",
  (state) => {
    const { microphone, said, join, speak, words, hear } = setup();
    microphone.localHearing(true);
    microphone.toggle();
    const relay = join("a");
    speak(60);
    words(relay, 1, 100, ["stop"], []);
    if (state === "off") {
      microphone.toggle();
      microphone.toggle();
    } else {
      microphone.sleep(true);
      microphone.sleep(false);
    }
    speak(61);
    relay.on.closed(1006);
    speak(...QUIET);
    hear("Stop.", true);
    expect(said.at(-1)).toMatchObject({ event: "utterance", id: "pc:1", text: "Stop." });
  },
);
