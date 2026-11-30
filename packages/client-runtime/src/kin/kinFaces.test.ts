import type { KinAgentId, KinMessageId, KinPresence, KinWakeupId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createKinLabelHold, kinWorkingLines } from "./kinLive.ts";

import {
  KIN_FACE_DOZE_AFTER_MS,
  KIN_INITIALS_TONES,
  kinAgentFaceState,
  kinFaceAfter,
  kinFaceBeat,
  kinEndedTurns,
  kinInitials,
  kinInitialsTone,
  kinLastTurnFailed,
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

describe("kinFaceAfter", () => {
  it("shows the done moment only when a busy turn ends", () => {
    expect(kinFaceAfter("writing", "idle")).toBe("done");
    expect(kinFaceAfter("reading", "idle")).toBe("done");
    expect(kinFaceAfter("done", "idle")).toBe("done");
    expect(kinFaceAfter("waiting", "idle")).toBe("idle");
    expect(kinFaceAfter("writing", "failed")).toBe("failed");
    expect(kinFaceAfter("idle", "thinking")).toBe("thinking");
    expect(kinFaceAfter("idle", "idle")).toBe("idle");
  });
});

describe("kinEndedTurns", () => {
  const turn = (agentId: string, state: KinPresence["state"], label: string | null = null) => ({
    agentId: agentId as KinAgentId,
    wakeupId: `w-${agentId}` as KinWakeupId,
    state,
    label,
  });

  it("names agents whose busy line went away, not held, stopped or continuing ones", () => {
    const previous = [
      turn("ada", "writing"),
      turn("finance", "working", "Checking my notes"),
      turn("ops", "paused"),
      turn("sales", "thinking"),
      turn("legal", "thinking"),
    ];
    const next = [turn("legal", "working", "Making a doc")];
    expect(kinEndedTurns(previous, next, (wakeupId) => wakeupId === "w-sales")).toEqual([
      "ada",
      "finance",
    ]);
    expect(kinEndedTurns(previous, [turn("ada", "seen")], () => false)).toContain("ada");
  });
});

describe("kinFaceBeat", () => {
  it("beats every few seconds awake and rarely once the chat has gone quiet", () => {
    const awake = Array.from({ length: 8 }, (_, index) => kinFaceBeat(index, 0));
    expect(new Set(awake.map((one) => one.beat))).toEqual(new Set(["blink", "tilt", "breath"]));
    expect(Math.max(...awake.map((one) => one.waitMs))).toBeLessThan(10_000);
    const dozing = Array.from({ length: 3 }, (_, index) =>
      kinFaceBeat(index, KIN_FACE_DOZE_AFTER_MS),
    );
    expect(Math.min(...dozing.map((one) => one.waitMs))).toBeGreaterThanOrEqual(14_000);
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
