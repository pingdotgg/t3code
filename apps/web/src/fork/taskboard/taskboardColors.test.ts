import type { AnytaskSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  assignProjectColor,
  AUTO_COLOR_ENTER_SCORE,
  AUTO_COLOR_EXIT_SCORE,
  type AutoProjectColors,
  computeProjectActivityScores,
  PROJECT_PALETTE,
  type ProjectColorOverrides,
  reconcileAutoProjectColors,
  resolveProjectColors,
} from "./taskboardColors";

const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const DAY_MS = 86_400_000;

let nextTaskId = 0;

function makeTask(
  projects: ReadonlyArray<string>,
  state: AnytaskSummary["state"] = "todo",
  updatedAt = "2026-12-01T12:00:00.000Z",
) {
  nextTaskId += 1;
  return {
    id: `t-${nextTaskId}`,
    title: `Task ${nextTaskId}`,
    overview: null,
    state,
    projects: [...projects],
    threadKey: null,
    status: null,
    ask: null,
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt,
    hasBody: false,
  } satisfies AnytaskSummary;
}

function repeat(count: number, project: string, state: AnytaskSummary["state"]) {
  return Array.from({ length: count }, () => makeTask([project], state));
}

function daysAgo(days: number): string {
  return new Date(NOW_MS - days * DAY_MS).toISOString();
}

/** Reconciles from `autoColors` and resolves, as the panel does for a ready snapshot. */
function settle(
  tasks: ReadonlyArray<AnytaskSummary>,
  overrides: ProjectColorOverrides = {},
  autoColors: AutoProjectColors = {},
  doneOmitted = false,
) {
  const auto = reconcileAutoProjectColors(tasks, overrides, autoColors, {
    doneOmitted,
    nowMs: NOW_MS,
  });
  return { auto, resolved: resolveProjectColors(tasks, overrides, auto) };
}

function coloredSlots(resolved: ReadonlyMap<string, number | null>) {
  return Array.from(resolved.values()).filter((slot): slot is number => slot !== null);
}

function expectNoSharedHue(resolved: ReadonlyMap<string, number | null>) {
  const slots = coloredSlots(resolved);
  expect(new Set(slots).size).toBe(slots.length);
}

describe("computeProjectActivityScores", () => {
  it("weights Blocked and In progress at 1, Todo at 1/4, and Done by a 7-day half-life", () => {
    const scores = computeProjectActivityScores(
      [
        makeTask(["blocked"], "blocked"),
        makeTask(["progress"], "in_progress"),
        makeTask(["todo"], "todo"),
        makeTask(["fresh"], "done", daysAgo(0)),
        makeTask(["week"], "done", daysAgo(7)),
        makeTask(["fortnight"], "done", daysAgo(14)),
        makeTask(["future"], "done", daysAgo(-3)),
        makeTask(["broken"], "done", "not a date"),
        makeTask(["shared", "todo"], "in_progress"),
      ],
      NOW_MS,
    );
    expect(scores.get("blocked")).toBe(1);
    expect(scores.get("progress")).toBe(1);
    expect(scores.get("todo")).toBe(1.25);
    expect(scores.get("fresh")).toBe(0.5);
    expect(scores.get("week")).toBeCloseTo(0.25, 10);
    expect(scores.get("fortnight")).toBeCloseTo(0.125, 10);
    // A clock skewed behind the task counts as age 0, never above the fresh weight.
    expect(scores.get("future")).toBe(0.5);
    expect(scores.get("broken")).toBe(0);
    expect(scores.get("shared")).toBe(1);
  });
});

describe("reconcileAutoProjectColors and resolveProjectColors", () => {
  it("colors projects at the enter score and keeps quieter projects gray", () => {
    const tasks = [
      ...repeat(2, "busy", "in_progress"),
      makeTask(["edge"], "blocked"),
      ...repeat(4, "edge", "todo"),
      ...repeat(2, "quiet", "todo"),
      makeTask(["single"], "in_progress"),
      ...repeat(7, "almost", "todo"),
    ];
    const { auto, resolved } = settle(tasks);
    expect(Object.keys(auto).toSorted()).toEqual(["busy", "edge"]);
    expect(resolved.get("busy")).toBe(auto.busy);
    expect(resolved.get("edge")).toBe(auto.edge);
    for (const project of ["quiet", "single", "almost"]) {
      expect(resolved.get(project)).toBeNull();
    }
    expectNoSharedHue(resolved);
    // The same board gives the same hues.
    expect(settle(tasks).auto).toEqual(auto);
  });

  it("keeps an earned hue inside the hysteresis band and releases it below the exit score", () => {
    const { auto } = settle(repeat(3, "busy", "blocked"));
    const slot = auto.busy;
    expect(slot).toBeTypeOf("number");

    // 1.5 is below the enter score but above the exit score: the hue stays, unchanged.
    const cooling = [makeTask(["busy"], "in_progress"), ...repeat(2, "busy", "todo")];
    const kept = settle(cooling, {}, auto);
    expect(kept.auto).toBe(auto);
    expect(kept.resolved.get("busy")).toBe(slot);
    // Exactly the exit score still holds the hue.
    expect(settle([makeTask(["busy"], "in_progress")], {}, auto).resolved.get("busy")).toBe(slot);

    // A newcomer with the same 1.5 has not earned a hue.
    expect(settle(cooling).resolved.get("busy")).toBeNull();

    // 0.75 falls below the exit score: the hue goes back and the project turns gray.
    const released = settle(repeat(3, "busy", "todo"), {}, auto);
    expect(released.auto).toEqual({});
    expect(released.resolved.get("busy")).toBeNull();
    expect(AUTO_COLOR_EXIT_SCORE).toBeLessThan(AUTO_COLOR_ENTER_SCORE);
  });

  it("lets Done tasks decay so a finished burst cools to gray", () => {
    const recent = Array.from({ length: 4 }, () => makeTask(["burst"], "done", daysAgo(0)));
    const { auto } = settle(recent);
    expect(auto.burst).toBeTypeOf("number");
    // Two weeks on, four Done tasks weigh 4 * 0.125 = 0.5.
    const old = Array.from({ length: 4 }, () => makeTask(["burst"], "done", daysAgo(14)));
    expect(settle(old, {}, auto).resolved.get("burst")).toBeNull();
  });

  it("holds every automatic hue while archived Done tasks are omitted", () => {
    const { auto } = settle([
      ...repeat(2, "busy", "in_progress"),
      ...repeat(2, "other", "blocked"),
    ]);
    const activeOnly = [makeTask(["busy"], "todo")];
    const frozen = settle(activeOnly, {}, auto, true);
    expect(frozen.auto).toBe(auto);
    expect(frozen.resolved.get("busy")).toBe(auto.busy);
    expect(frozen.resolved.has("other")).toBe(false);
    // A complete snapshot releases them again.
    expect(settle(activeOnly, {}, auto, false).auto).toEqual({});
  });

  it("gives at most one project each hue and leaves the quietest busy projects gray", () => {
    const projects = Array.from({ length: PROJECT_PALETTE.length + 2 }, (_, i) => `p${i}`);
    // p0 is the busiest, and each next project is quieter, all above the enter score.
    const tasks = projects.flatMap((project, index) =>
      repeat(projects.length + 2 - index, project, "in_progress"),
    );
    const { resolved } = settle(tasks);
    expect(coloredSlots(resolved)).toHaveLength(PROJECT_PALETTE.length);
    expectNoSharedHue(resolved);
    expect(resolved.get("p8")).toBeNull();
    expect(resolved.get("p9")).toBeNull();
  });

  it("repairs saved automatic hues that are invalid, duplicated, or taken by a pick", () => {
    const tasks = [
      ...repeat(3, "alpha", "blocked"),
      ...repeat(2, "beta", "blocked"),
      ...repeat(2, "gamma", "blocked"),
      ...repeat(2, "delta", "blocked"),
    ];
    const { auto, resolved } = settle(
      tasks,
      { delta: 1 },
      { alpha: 3, beta: 3, gamma: 99, delta: 4, zeta: 1 },
    );
    expect(auto.alpha).toBe(3);
    expect(auto.beta).not.toBe(3);
    expect(auto.gamma).not.toBe(99);
    // A pick always wins over an automatic hue for the same project.
    expect(Object.hasOwn(auto, "delta")).toBe(false);
    expect(Object.hasOwn(auto, "zeta")).toBe(false);
    expect(resolved.get("delta")).toBe(1);
    expectNoSharedHue(resolved);
  });

  it("returns the same automatic hues object when nothing changed", () => {
    const tasks = repeat(2, "busy", "blocked");
    const { auto } = settle(tasks);
    expect(settle(tasks, {}, auto).auto).toBe(auto);
  });
});

describe("assignProjectColor", () => {
  const tasks = [
    ...repeat(3, "alpha", "blocked"),
    ...repeat(2, "beta", "in_progress"),
    makeTask(["quiet"], "todo"),
  ];

  it("colors a quiet project and pins a busy project gray", () => {
    const { auto, resolved } = settle(tasks);
    expect(resolved.get("quiet")).toBeNull();
    const unused = [...PROJECT_PALETTE.keys()].find(
      (slot) => !coloredSlots(resolved).includes(slot),
    )!;

    const picked = assignProjectColor("quiet", unused, resolved, {
      overrides: {},
      autoColors: auto,
    });
    expect(settle(tasks, picked.overrides, picked.autoColors).resolved.get("quiet")).toBe(unused);

    const gray = assignProjectColor("alpha", null, resolved, { overrides: {}, autoColors: auto });
    expect(gray.overrides).toEqual({ alpha: null });
    expect(Object.hasOwn(gray.autoColors, "alpha")).toBe(false);
    const after = settle(tasks, gray.overrides, gray.autoColors);
    expect(after.resolved.get("alpha")).toBeNull();
    expect(Object.hasOwn(after.auto, "alpha")).toBe(false);
  });

  it("swaps hues with an automatic owner so no two projects share one", () => {
    const { auto, resolved } = settle(tasks);
    const alphaSlot = resolved.get("alpha")!;
    const betaSlot = resolved.get("beta")!;

    const swapped = assignProjectColor("alpha", betaSlot, resolved, {
      overrides: {},
      autoColors: auto,
    });
    expect(swapped.overrides).toEqual({ alpha: betaSlot });
    expect(swapped.autoColors).toEqual({ beta: alphaSlot });
    const after = settle(tasks, swapped.overrides, swapped.autoColors).resolved;
    expect(after.get("alpha")).toBe(betaSlot);
    expect(after.get("beta")).toBe(alphaSlot);
    expectNoSharedHue(after);

    // A gray project taking an automatic hue sends that owner back to automatic assignment,
    // where it takes a free hue.
    const taken = assignProjectColor("quiet", alphaSlot, resolved, {
      overrides: {},
      autoColors: auto,
    });
    expect(Object.hasOwn(taken.autoColors, "alpha")).toBe(false);
    const takenAfter = settle(tasks, taken.overrides, taken.autoColors).resolved;
    expect(takenAfter.get("quiet")).toBe(alphaSlot);
    expect(takenAfter.get("alpha")).not.toBeNull();
    expectNoSharedHue(takenAfter);
  });

  it("swaps hues with a picked owner and sends it gray when the picker was gray", () => {
    const overrides: ProjectColorOverrides = { beta: 5 };
    const { auto, resolved } = settle(tasks, overrides);
    const alphaSlot = resolved.get("alpha")!;

    const swapped = assignProjectColor("alpha", 5, resolved, { overrides, autoColors: auto });
    expect(swapped.overrides).toEqual({ alpha: 5, beta: alphaSlot });
    const after = settle(tasks, swapped.overrides, swapped.autoColors).resolved;
    expect(after.get("alpha")).toBe(5);
    expect(after.get("beta")).toBe(alphaSlot);
    expectNoSharedHue(after);

    const taken = assignProjectColor("quiet", 5, resolved, { overrides, autoColors: auto });
    expect(taken.overrides).toEqual({ beta: null, quiet: 5 });
    const takenAfter = settle(tasks, taken.overrides, taken.autoColors).resolved;
    expect(takenAfter.get("quiet")).toBe(5);
    expect(takenAfter.get("beta")).toBeNull();
    expectNoSharedHue(takenAfter);
  });

  it("drops saved hues of off-board projects that would later contest the pick", () => {
    const { auto, resolved } = settle(tasks);
    const unused = [...PROJECT_PALETTE.keys()].find(
      (slot) => !coloredSlots(resolved).includes(slot),
    )!;
    const next = assignProjectColor("quiet", unused, resolved, {
      overrides: { offboard: unused },
      autoColors: { ...auto, archived: unused },
    });
    expect(next.overrides).toEqual({ quiet: unused });
    expect(next.autoColors).toEqual(auto);
  });
});
