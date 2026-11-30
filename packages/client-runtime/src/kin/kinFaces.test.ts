import type { KinAgentId, KinMessageId, KinPresence, KinWakeupId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createKinLabelHold, kinWorkingLines } from "./kinLive.ts";

import {
  KIN_FACE_DOZE_AFTER_MS,
  KIN_INITIALS_TONES,
  kinAgentFaceState,
  KIN_FACE_REST,
  kinFaceStep,
  kinTurnLanded,
  type KinFaceState,
  kinFaceBeat,
  kinEndedTurns,
  kinInitials,
  kinInitialsFontSize,
  kinInitialsTone,
  kinLastTurnFailed,
  kinLineSlots,
  kinLiveFaces,
} from "./kinFaces.ts";

describe("kinInitials", () => {
  it.each([
    ["Zoya Sheikh", "ZS"],
    ["  arjun   rao ", "AR"],
    ["Maria de la Cruz", "MC"],
    ["Meera", "M"],
    ["élodie durand", "ÉD"],
    ["Дмитрий Иванов", "ДИ"],
    ["山田太郎", "山"],
    ["김 민준", "김"],
    ["(Ana) Lima", "AL"],
    ["meera@example.com", "M"],
    ["🦊", "🦊"],
    ["", "?"],
    [null, "?"],
  ])("%j reads %j", (name, expected) => {
    expect(kinInitials(name)).toBe(expected);
  });

  it("gives a single glyph more room than two letters in the same circle", () => {
    expect(kinInitialsFontSize("ZS", 16)).toBe(7);
    expect(kinInitialsFontSize("山", 16)).toBeGreaterThan(kinInitialsFontSize("ZS", 16));
    expect(kinInitialsFontSize("M", 24)).toBeGreaterThan(kinInitialsFontSize("MC", 24));
    // A glyph with a combining mark, or an emoji, is still one glyph.
    expect(kinInitialsFontSize("É", 24)).toBe(kinInitialsFontSize("M", 24));
    expect(kinInitialsFontSize("🦊", 24)).toBe(kinInitialsFontSize("M", 24));
    // Never larger than the circle can hold.
    for (const size of [16, 18, 24, 28, 40, 96])
      expect(kinInitialsFontSize("山", size)).toBeLessThanOrEqual(size * 0.6);
  });
});

describe("kinInitialsTone", () => {
  it("keeps one person's colour and spreads people over the set", () => {
    expect(kinInitialsTone("person:p1")).toBe(kinInitialsTone("person:p1"));
    const used = new Set(
      Array.from({ length: 64 }, (_, index) => kinInitialsTone(`person:p${index}`)),
    );
    expect(used.size).toBe(KIN_INITIALS_TONES.length);
  });

  it("keeps white letters at 4.5:1 or better on every fill", () => {
    const linear = (channel: number) => {
      const c = channel / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    for (const tone of KIN_INITIALS_TONES) {
      const [r, g, b] = [1, 3, 5].map((at) => linear(Number.parseInt(tone.slice(at, at + 2), 16)));
      const luminance = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      expect(1.05 / (luminance + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// A working line as the person sees it: the presence's state and the line's shown words.
const row = (state: KinPresence["state"], text: string) => ({
  presence: { state },
  line: { text },
});

describe("kinAgentFaceState", () => {
  it.each([
    [undefined, false, "idle"],
    [undefined, true, "failed"],
    [row("starting", "Starting…"), false, "thinking"],
    [row("starting", "Starting · 0:21"), false, "thinking"],
    [row("thinking", "Thinking…"), false, "thinking"],
    [row("writing", "Writing a reply…"), false, "writing"],
    [row("working", "Checking my notes"), false, "reading"],
    [row("working", "Reading a pull request"), false, "reading"],
    [row("working", "Looking at what you sent"), false, "reading"],
    [row("working", "Making a doc"), false, "writing"],
    [row("working", "Setting a reminder"), false, "writing"],
    [row("working", "Working…"), false, "thinking"],
    [row("working", ""), false, "thinking"],
    [row("working", "Couldn't post: limit"), false, "failed"],
    [row("paused", "Paused"), false, "waiting"],
    [row("deferred", "Waiting for budget"), false, "waiting"],
    [row("stalled", "No output for 3 min"), false, "waiting"],
  ] as const)("%j (failed %j) shows %j", (shown, failed, expected) => {
    expect(kinAgentFaceState(shown, failed)).toBe(expected);
  });

  it("reads the label the line shows, so churn under a held label changes nothing", () => {
    const start = Date.parse("2026-11-30T09:00:00.000Z");
    let elapsed = 0;
    vi.useFakeTimers({ now: start });
    const hold = createKinLabelHold();
    const advance = (ms: number) => {
      elapsed += ms;
      vi.advanceTimersByTime(ms);
    };
    const turn = (state: KinPresence["state"], label: string): KinPresence => ({
      agentId: "agent-finn" as KinAgentId,
      wakeupId: "w-finn" as KinWakeupId,
      state,
      label,
      startedAt: "2026-11-30T09:00:00.000Z",
      since: "2026-11-30T09:00:00.000Z",
    });
    const faces = (entries: ReadonlyArray<KinPresence>) => {
      hold.sync(entries);
      return kinWorkingLines(entries, start + elapsed, () => false, hold.snapshot()).map((one) =>
        kinAgentFaceState(one, false),
      );
    };
    expect(faces([turn("working", "Checking my notes")])).toEqual(["reading"]);
    for (const state of ["thinking", "working", "thinking"] as const) {
      advance(250);
      expect(faces([turn(state, state === "thinking" ? "Thinking" : "Checking my notes")])).toEqual(
        ["reading"],
      );
    }
    advance(2_000);
    expect(faces([turn("thinking", "Thinking")])).toEqual(["thinking"]);
    hold.dispose();
    vi.useRealTimers();
  });
});

describe("kinLastTurnFailed", () => {
  const posted = (messageId: string, progress?: true) => ({
    messageId: messageId as KinMessageId,
    status: "posted" as const,
    ...(progress === undefined ? {} : { progress }),
  });

  it("reads only the newest posted message that isn't a progress update", () => {
    expect(kinLastTurnFailed([posted("m1"), posted("kin-failed:w1")])).toBe(true);
    expect(kinLastTurnFailed([posted("kin-no-reply:w1"), posted("m2")])).toBe(false);
    expect(kinLastTurnFailed([posted("kin-partway:w1"), posted("m2", true)])).toBe(true);
    expect(kinLastTurnFailed([posted("kin-retrying:w1")])).toBe(false);
    expect(kinLastTurnFailed([])).toBe(false);
  });
});

// The host's messages for one chat: an agent's reply, a progress update, the host's notices.
const T = (minute: number) => `2026-11-30T09:${String(minute).padStart(2, "0")}:00.000Z`;
const said = (agentId: string, minute: number, extra: { progress?: true; id?: string } = {}) => ({
  messageId: (extra.id ?? `m-${agentId}-${minute}`) as KinMessageId,
  status: "posted" as const,
  author: {
    _tag: "agent" as const,
    agentId: agentId as KinAgentId,
    memberId: `m-${agentId}` as never,
    ownerPersonId: "p-me" as never,
    threadId: "t-1" as never,
  },
  createdAt: T(minute),
  ...(extra.progress === undefined ? {} : { progress: extra.progress }),
});
const notice = (id: string, minute: number) => ({
  messageId: id as KinMessageId,
  status: "posted" as const,
  author: { _tag: "system" as const },
  createdAt: T(minute),
});
const finnTurn = { agentId: "agent-finn", wakeupId: "w-1", startedAt: T(10) };

describe("kinTurnLanded", () => {
  it("lands only on a message from that agent since its turn began", () => {
    expect(kinTurnLanded([said("agent-finn", 11)], finnTurn)).toBe(true);
    // An older reply, another agent's, or a progress update is not this turn's reply.
    expect(kinTurnLanded([said("agent-finn", 9)], finnTurn)).toBe(false);
    expect(kinTurnLanded([said("agent-ada", 11)], finnTurn)).toBe(false);
    expect(kinTurnLanded([said("agent-finn", 11, { progress: true })], finnTurn)).toBe(false);
    expect(kinTurnLanded([], finnTurn)).toBe(false);
  });

  it("never lands a turn someone stopped or the host gave up on", () => {
    expect(kinTurnLanded([said("agent-finn", 11), notice("kin-stopped:w-1", 12)], finnTurn)).toBe(
      false,
    );
    for (const prefix of ["kin-no-reply", "kin-partway", "kin-failed"])
      expect(kinTurnLanded([said("agent-finn", 11), notice(`${prefix}:w-1`, 12)], finnTurn)).toBe(
        false,
      );
    // A retry that worked: its notice said "trying again", then the reply came.
    expect(kinTurnLanded([notice("kin-retrying:w-1", 11), said("agent-finn", 12)], finnTurn)).toBe(
      true,
    );
  });
});

describe("kinFaceStep", () => {
  type Step = {
    state: KinFaceState;
    turn: typeof finnTurn | null;
    messages: ReadonlyArray<ReturnType<typeof said> | ReturnType<typeof notice>>;
  };
  const run = (steps: ReadonlyArray<Step>) => {
    let memory = KIN_FACE_REST;
    return steps.map((step) => {
      const next = kinFaceStep(memory, step);
      memory = next.memory;
      return next.done;
    });
  };
  const working: Step = { state: "reading", turn: finnTurn, messages: [] };

  it("hops once when the reply lands, before or after the line ends", () => {
    const replied = [said("agent-finn", 11)];
    expect(
      run([
        working,
        { state: "idle", turn: null, messages: replied },
        { state: "idle", turn: null, messages: replied },
      ]),
    ).toEqual([false, true, false]);
    expect(
      run([
        working,
        { state: "idle", turn: null, messages: [] },
        { state: "idle", turn: null, messages: replied },
      ]),
    ).toEqual([false, false, true]);
  });

  it("rests without a hop when the turn was stopped, failed or posted nothing", () => {
    expect(
      run([working, { state: "idle", turn: null, messages: [notice("kin-stopped:w-1", 11)] }]),
    ).toEqual([false, false]);
    expect(
      run([working, { state: "failed", turn: null, messages: [notice("kin-failed:w-1", 11)] }]),
    ).toEqual([false, false]);
    expect(run([working, { state: "idle", turn: null, messages: [] }])).toEqual([false, false]);
  });

  it("waits through a failed attempt and hops for the retry's reply", () => {
    const retrying = [notice("kin-retrying:w-1", 11)];
    expect(
      run([
        working,
        { state: "idle", turn: null, messages: retrying },
        { state: "thinking", turn: finnTurn, messages: retrying },
        { state: "idle", turn: null, messages: [...retrying, said("agent-finn", 12)] },
      ]),
    ).toEqual([false, false, false, true]);
  });

  it("does not hop for a reply that was already there when the chat opened", () => {
    expect(run([{ state: "idle", turn: null, messages: [said("agent-finn", 11)] }])).toEqual([
      false,
    ]);
  });
});

describe("kinEndedTurns", () => {
  const line = (agentId: string, state: KinPresence["state"]) => ({
    agentId: agentId as KinAgentId,
    wakeupId: `w-${agentId}` as KinWakeupId,
    state,
    startedAt: T(10),
  });

  it("names the turns whose line went away", () => {
    const previous = [line("ada", "writing"), line("ops", "paused"), line("legal", "thinking")];
    expect(kinEndedTurns(previous, [line("legal", "working")])).toEqual([
      { agentId: "ada", wakeupId: "w-ada", startedAt: T(10) },
      { agentId: "ops", wakeupId: "w-ops", startedAt: T(10) },
    ]);
    expect(kinEndedTurns(previous, [line("ada", "seen")]).map((one) => one.agentId)).toContain(
      "ada",
    );
  });
});

describe("kinFaceBeat", () => {
  it("beats every few seconds awake and rarely once the chat has gone quiet", () => {
    const awake = Array.from({ length: 8 }, (_, index) => kinFaceBeat(index, 0, "web"));
    expect(new Set(awake.map((one) => one.beat))).toEqual(new Set(["blink", "tilt", "breath"]));
    expect(Math.max(...awake.map((one) => one.waitMs))).toBeLessThan(10_000);
    const dozing = Array.from({ length: 3 }, (_, index) =>
      kinFaceBeat(index, KIN_FACE_DOZE_AFTER_MS, "web"),
    );
    expect(Math.min(...dozing.map((one) => one.waitMs))).toBeGreaterThanOrEqual(14_000);
  });

  it("keeps the phone's costly beats rare: blinks at the web's rhythm, a tilt or breath now and then", () => {
    const web = Array.from({ length: 24 }, (_, index) => kinFaceBeat(index, 0, "web"));
    const phone = Array.from({ length: 24 }, (_, index) => kinFaceBeat(index, 0, "phone"));
    const costly = (one: { beat: string }) => one.beat !== "blink";
    expect(phone.map((one) => one.waitMs)).toEqual(web.map((one) => one.waitMs));
    expect(phone.filter(costly).length).toBeLessThan(web.filter(costly).length / 2);
    expect(phone.filter(costly).length).toBeGreaterThan(0);
    expect(phone.some((one, i) => i > 0 && costly(one) && costly(phone[i - 1]!))).toBe(false);
    expect(new Set(phone.filter(costly).map((one) => one.beat))).toEqual(
      new Set(["tilt", "breath"]),
    );
  });
});

describe("kinLineSlots", () => {
  it("keeps a finished face in its own row while the lines below it still work", () => {
    // Two at work; the upper one replies and hops where it stood, the other stays below it.
    let slots = kinLineSlots([], ["chief", "finance"]);
    expect(slots).toEqual(["chief", "finance"]);
    slots = kinLineSlots(slots, ["finance", "chief"]);
    expect(slots).toEqual(["chief", "finance"]);
    // A newcomer takes the next row; a face that has gone gives its row up.
    slots = kinLineSlots(slots, ["finance", "ops", "chief"]);
    expect(slots).toEqual(["chief", "finance", "ops"]);
    expect(kinLineSlots(slots, ["finance", "ops"])).toEqual(["finance", "ops"]);
    expect(kinLineSlots(slots, [])).toEqual([]);
  });
});

describe("kinLiveFaces", () => {
  it("lets a direct chat's header and one working line move", () => {
    const live = kinLiveFaces({ direct: true, lines: ["ada", "finance"] });
    expect(live.header).toBe(true);
    expect([...live.lines]).toEqual(["ada"]);
  });

  it("lets a group move only its first two working lines", () => {
    const live = kinLiveFaces({ direct: false, lines: ["ada", "finance", "ops"] });
    expect(live.header).toBe(false);
    expect([...live.lines]).toEqual(["ada", "finance"]);
    expect(kinLiveFaces({ direct: false, lines: [] }).lines.size).toBe(0);
  });
});
