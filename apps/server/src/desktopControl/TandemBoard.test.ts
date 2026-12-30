import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemAction, TandemDecision } from "@t3tools/contracts/tandemSession";
import { describe, expect, it } from "@effect/vitest";

import * as TandemBoard from "./TandemBoard.ts";

const now = "2026-12-29T12:00:00.000Z";
const thread = (id: string) => ThreadId.make(`thread:${id}`);
const context = (...rewritten: ReadonlyArray<string>): TandemBoard.ApplyContext => ({
  now,
  rewritten: new Set(rewritten),
  ground: () => ({ words: 1, said: 1, at: 1 }),
});
const decision = (
  id: string,
  actions: ReadonlyArray<TandemAction>,
  slip?: TandemDecision["slip"],
): TandemDecision => ({
  id,
  heard: { rev: 1, settled: 0, tentative: true, audioMs: 0 },
  actions,
  ...(slip === undefined ? {} : { slip }),
});
const kinds = (applied: TandemBoard.Applied) => applied.effects.map((effect) => effect.kind);

/** A board with one bubble `b1` whose thread runs; `stepped` once it has done something. */
const running = (stepped: boolean) => {
  const started = TandemBoard.applyDecision(
    TandemBoard.emptyState("fallback"),
    decision("d1", [{ kind: "start", goal: "Check payments" }]),
    context(),
  );
  const { state } = TandemBoard.launched(started.state, "b1", thread("b1"));
  return stepped ? TandemBoard.stepped(state, "b1") : state;
};

describe("applyDecision", () => {
  it("starts a bubble once the slip has an action and a target", () => {
    const empty = TandemBoard.emptyState("fallback");
    const half = TandemBoard.applyDecision(
      empty,
      decision("d1", [], { action: "Open", target: null }),
      context(),
    );
    expect(half.effects).toEqual([]);
    const both = TandemBoard.applyDecision(
      half.state,
      decision("d2", [], { action: "Open", target: "Stripe" }),
      context(),
    );
    expect(both.effects).toEqual([{ kind: "launch", bubbleId: "b1", goal: "Open Stripe" }]);
    const again = TandemBoard.applyDecision(
      both.state,
      decision("d3", [], { action: "open", target: "Stripe" }),
      context(),
    );
    expect(again.effects).toEqual([]);
  });

  it("keeps the work's short name through launch and additions, and drops it on a correction", () => {
    const begun = TandemBoard.applyDecision(
      TandemBoard.emptyState("fallback"),
      decision("d1", [{ kind: "start", goal: "Check payments", status: "Checking PayPal" }]),
      context(),
    );
    const corrected = TandemBoard.applyDecision(
      begun.state,
      decision("d2", [
        { kind: "steer", bubbleId: "b1", text: "In Stripe", status: "Checking Stripe" },
      ]),
      context(),
    );
    const statusOf = (state: TandemBoard.SessionState) => state.board.bubbles[0]?.status;
    const { state } = TandemBoard.launched(corrected.state, "b1", thread("b1"));
    expect(statusOf(state)).toBe("Checking Stripe");
    const send = (kind: "add" | "steer") =>
      TandemBoard.applyDecision(
        state,
        decision("d3", [{ kind, bubbleId: "b1", text: "Refunds" }]),
        context(),
      ).state;
    expect(statusOf(send("add"))).toBe("Checking Stripe");
    expect(statusOf(send("steer"))).toBe("Working");
  });

  it("replaces a slip's bubble silently before its first step and corrects it after", () => {
    const start = TandemBoard.applyDecision(
      TandemBoard.emptyState("fallback"),
      decision("d1", [], { action: "Open", target: "Stripe" }),
      context(),
    );
    const { state } = TandemBoard.launched(start.state, "b1", thread("b1"));
    const changed = decision("d2", [], { action: "Open", target: "Shopify" });
    const before = TandemBoard.applyDecision(state, changed, context());
    expect(kinds(before)).toEqual(["end", "launch"]);
    expect(before.state.board.bubbles.map(({ goal }) => goal)).toEqual(["Open Shopify"]);
    const after = TandemBoard.applyDecision(TandemBoard.stepped(state, "b1"), changed, context());
    expect(after.effects).toMatchObject([{ kind: "send", restart: true }]);
    expect(after.state.board.bubbles).toMatchObject([{ id: "b1", goal: "Open Shopify" }]);
  });

  it("starts a slip's bubble next to keep, and a second request leaves the first alone", () => {
    const build = TandemBoard.applyDecision(
      TandemBoard.emptyState("fallback"),
      decision("d1", [{ kind: "keep" }], { action: "Check", target: "the build" }),
      context(),
    );
    expect(kinds(build)).toEqual(["launch"]);
    const { state } = TandemBoard.launched(build.state, "b1", thread("b1"));
    const next = TandemBoard.applyDecision(
      state,
      decision("d2", [], { action: "Find", target: null }),
      context(),
    );
    const flight = TandemBoard.applyDecision(
      next.state,
      decision("d3", [], { action: "Find", target: "a flight" }),
      context(),
    );
    expect([...kinds(next), ...kinds(flight)]).toEqual(["launch"]);
    expect(flight.state.board.bubbles.map(({ goal }) => goal)).toEqual([
      "Check the build",
      "Find a flight",
    ]);
  });

  it("lets finished work go, with a log line, while the slip starts what comes next", () => {
    const next = TandemBoard.applyDecision(
      TandemBoard.landed(running(false), "b1", "Done"),
      decision("d2", [{ kind: "pop", bubbleId: "b1" }], { action: "Open", target: "Shopify" }),
      context(),
    );
    expect(kinds(next)).toEqual(["end", "log", "launch"]);
    expect(next.effects[1]).toMatchObject({
      entry: { bubbleId: "b1", outcome: { why: "Finished, and the subject moved on." } },
    });
  });

  it("holds words for a bubble until its thread exists, without those a rewrite replaced", () => {
    const started = TandemBoard.applyDecision(
      TandemBoard.emptyState("fallback"),
      decision("d1", [
        { kind: "start", goal: "Check payments" },
        { kind: "add", bubbleId: "b1", text: "for Dismember" },
      ]),
      context(),
    );
    const corrected = TandemBoard.applyDecision(
      started.state,
      decision("d2", [{ kind: "add", bubbleId: "b1", text: "for December" }]),
      context("d1"),
    );
    expect(corrected.effects).toEqual([]);
    const { effects } = TandemBoard.launched(corrected.state, "b1", thread("b1"));
    expect(effects).toEqual([
      { kind: "send", threadId: thread("b1"), text: "for December", restart: false },
    ]);
  });

  it("follows a delivered addition with a correction when its words were rewritten", () => {
    const sent = TandemBoard.applyDecision(
      running(true),
      decision("d2", [{ kind: "add", bubbleId: "b1", text: "for Dismember" }]),
      context(),
    );
    const fixed = TandemBoard.applyDecision(
      sent.state,
      decision("d3", [{ kind: "add", bubbleId: "b1", text: "for December" }]),
      context("d2"),
    );
    expect(fixed.effects).toMatchObject([
      { kind: "send", restart: false, text: expect.stringContaining("corrects") },
    ]);
  });

  it("restarts a steered bubble with the correction and its findings", () => {
    const state = TandemBoard.reported(running(true), "b1", "42 payments failed");
    const steered = TandemBoard.applyDecision(
      state,
      decision("d2", [{ kind: "steer", bubbleId: "b1", text: "Look at refunds" }]),
      context(),
    );
    expect(steered.state.board.bubbles[0]?.goal).toBe("Look at refunds");
    expect(steered.effects).toMatchObject([
      {
        kind: "send",
        restart: true,
        goal: "Look at refunds",
        text: expect.stringMatching(/Look at refunds[\s\S]*42 payments failed/),
      },
    ]);
  });

  it("logs a popped bubble only after it ran a step", () => {
    const pop = decision("d2", [{ kind: "pop", bubbleId: "b1", why: "Not needed" }]);
    expect(kinds(TandemBoard.applyDecision(running(false), pop, context()))).toEqual(["end"]);
    const popped = TandemBoard.applyDecision(running(true), pop, context());
    expect(popped.effects).toMatchObject([
      { kind: "end", threadId: thread("b1") },
      { kind: "log", entry: { outcome: { kind: "popped", why: "Not needed" } } },
    ]);
    expect(popped.state.board.bubbles).toEqual([]);
  });

  it("ends a bubble popped while its thread was starting", () => {
    const started = TandemBoard.applyDecision(
      TandemBoard.emptyState("fallback"),
      decision("d1", [{ kind: "start", goal: "Check payments" }]),
      context(),
    );
    const popped = TandemBoard.applyDecision(
      started.state,
      decision("d2", [{ kind: "pop", bubbleId: "b1" }]),
      context(),
    );
    expect(popped.effects).toEqual([]);
    expect(TandemBoard.launched(popped.state, "b1", thread("b1")).effects).toEqual([
      { kind: "end", bubbleId: "b1", threadId: thread("b1") },
    ]);
  });

  it("shares findings and waiting words when bubbles merge", () => {
    const first = TandemBoard.reported(running(true), "b1", "42 payments failed");
    const two = TandemBoard.applyDecision(
      first,
      decision("d2", [{ kind: "start", goal: "Check refunds" }]),
      context(),
    );
    const { state } = TandemBoard.launched(two.state, "b2", thread("b2"));
    const merged = TandemBoard.applyDecision(
      state,
      decision("d3", [{ kind: "merge", from: "b1", into: "b2" }]),
      context(),
    );
    expect(merged.state.board.bubbles).toMatchObject([
      { id: "b2", findings: ["42 payments failed"] },
    ]);
    expect(merged.effects).toMatchObject([
      { kind: "end", threadId: thread("b1") },
      { kind: "log", entry: { outcome: { kind: "merged", into: "b2" } } },
      { kind: "send", threadId: thread("b2"), text: expect.stringContaining("Check payments") },
    ]);
  });

  it("moves approvals with a merge, asks for them one at a time, and drops them with a pop", () => {
    const step = (what: string) => ({ action: "send" as const, what, to: "Sam" });
    const two = TandemBoard.applyDecision(
      running(true),
      decision("d2", [
        { kind: "approve", bubbleId: "b1", ...step("Late") },
        { kind: "start", goal: "Send the report", clear: step("The report") },
        { kind: "start", goal: "Send the invoice" },
      ]),
      context(),
    );
    expect(two.effects).toMatchObject([
      { kind: "launch", bubbleId: "b2", approved: expect.stringContaining("The report") },
      { kind: "launch", bubbleId: "b3" },
    ]);
    const merged = TandemBoard.applyDecision(
      two.state,
      decision("d3", [
        { kind: "merge", from: "b2", into: "b1" },
        { kind: "merge", from: "b1", into: "b3" },
      ]),
      context(),
    ).state;
    expect(TandemBoard.mayDo(merged, "b3", "send")).toBe("approved");
    expect(TandemBoard.mayDo(merged, "b3", "delete")).toBe("refused");
    expect(merged.board.bubbles[0]?.approval).toMatchObject({ bubbleId: "b3", what: "Late" });
    const refused = TandemBoard.declined(merged, merged.board.bubbles[0]?.approval?.id ?? "", 0);
    expect(refused.board.bubbles[0]?.approval).toMatchObject({ what: "The report" });
    const popped = TandemBoard.applyDecision(
      merged,
      decision("d4", [{ kind: "pop", bubbleId: "b3" }]),
      context(),
    ).state;
    expect(TandemBoard.mayDo(popped, "b3", "send")).toBe("refused");
  });

  it("approves a clear request that starts from the slip, once", () => {
    const slip = { action: "Delete", target: "the old demo project" };
    const clear = { action: "delete" as const, what: "The old demo project", to: "The Hub" };
    const at = (state: TandemBoard.SessionState, id: string, next: TandemDecision["slip"]) =>
      TandemBoard.applyDecision(state, decision(id, [], next), context());
    const empty = TandemBoard.emptyState("fallback");
    expect(at(empty, "d1", { ...slip, clear }).effects).toMatchObject([
      { kind: "launch", bubbleId: "b1", approved: expect.stringContaining("old demo project") },
    ]);
    const started = at(empty, "d1", slip);
    expect(TandemBoard.mayDo(started.state, "b1", "delete")).toBe("refused");
    const finished = at(started.state, "d2", { ...slip, clear });
    expect(TandemBoard.mayDo(finished.state, "b1", "delete")).toBe("approved");
    expect(at(finished.state, "d3", { ...slip, clear })).toEqual({
      state: finished.state,
      effects: [],
    });
  });

  it("approves the step an instruction names, and leaves the others asked about", () => {
    const send = { action: "send" as const, what: "Late", to: "Sam" };
    const remove = { action: "delete" as const, what: "Project X", to: "The Hub" };
    const asked = TandemBoard.applyDecision(
      running(true),
      decision("d2", [
        { kind: "approve", bubbleId: "b1", ...send },
        { kind: "approve", bubbleId: "b1", ...remove },
      ]),
      context(),
    ).state;
    const { state } = TandemBoard.applyDecision(
      asked,
      decision("d3", [
        { kind: "approve", bubbleId: "b1", ...send },
        { kind: "approved", bubbleId: "b1", via: "instruction" },
      ]),
      context(),
    );
    expect(TandemBoard.mayDo(state, "b1", "send")).toBe("approved");
    expect(TandemBoard.mayDo(state, "b1", "delete")).toBe("refused");
    expect(state.board.bubbles[0]?.approval).toMatchObject(remove);
  });

  it("approves every step one instruction names, and a changed one as a new version", () => {
    const step = (to: string, what = "The notes") => ({ action: "send" as const, what, to });
    const clearly = (one: ReturnType<typeof step>): ReadonlyArray<TandemAction> => [
      { kind: "approve", bubbleId: "b1", ...one },
      { kind: "approved", bubbleId: "b1", via: "instruction" },
    ];
    const both = [...clearly(step("Brian")), ...clearly(step("Kim"))];
    const texts = (applied: TandemBoard.Applied) =>
      applied.effects.flatMap((effect) => (effect.kind === "send" ? effect.text : []));
    const at = (
      state: TandemBoard.SessionState,
      id: string,
      actions: ReadonlyArray<TandemAction>,
    ) =>
      TandemBoard.applyDecision(state, decision(id, actions), {
        ...context(),
        unsettled: id === "d2" ? 5 : 7,
      }).state;
    const settled = (state: TandemBoard.SessionState) =>
      texts(TandemBoard.settle(state, { settled: 7, endOf: () => 7 })).join("\n");

    expect(
      texts(TandemBoard.applyDecision(running(true), decision("d2", both), context())),
    ).toEqual([expect.stringContaining("(Brian)"), expect.stringContaining("(Kim)")]);
    // The second name comes while the first is still being heard.
    const first = at(running(true), "d2", clearly(step("Brian")));
    const more: TandemAction = { kind: "add", bubbleId: "b1", text: "Kim gets them too" };
    for (const actions of [both, [more, ...clearly(step("Kim"))]]) {
      const heard = settled(at(first, "d3", actions));
      expect(heard).toContain("(Brian): The notes");
      expect(heard).toContain("(Kim): The notes");
    }
    const changed = settled(at(first, "d3", clearly(step("Kim"))));
    expect(changed).toContain("(Kim)");
    expect(changed).not.toContain("(Brian)");
    const longer = settled(at(first, "d3", [more, ...clearly(step("Brian", "The new notes"))]));
    expect(longer).toContain("The new notes");
    expect(longer).not.toContain(": The notes");
  });

  it("takes a yes only for the question that was on the board", () => {
    const ask = (action: "send" | "delete"): TandemAction => ({
      kind: "approve",
      bubbleId: "b1",
      action,
      what: "The draft",
      to: "Sam",
    });
    const yes: TandemAction = { kind: "approved", bubbleId: "b1", via: "spoken-yes" };
    const waiting = TandemBoard.applyDecision(
      running(true),
      decision("d2", [ask("send"), ask("delete")]),
      context(),
    ).state;
    const { state } = TandemBoard.applyDecision(waiting, decision("d3", [yes, yes]), context());
    expect(TandemBoard.mayDo(state, "b1", "send")).toBe("approved");
    expect(TandemBoard.mayDo(state, "b1", "delete")).toBe("refused");
    expect(state.board.bubbles[0]?.approval).toMatchObject({ action: "delete" });
  });

  it("keeps an approval out of new work when a finished bubble is part of a merge", () => {
    const clear = { action: "send" as const, what: "The report", to: "Sam" };
    const two = TandemBoard.applyDecision(
      TandemBoard.emptyState("fallback"),
      decision("d1", [
        { kind: "start", goal: "Send the report", clear },
        { kind: "start", goal: "Check refunds" },
        { kind: "approve", bubbleId: "b1", action: "delete", what: "The draft", to: "Docs" },
      ]),
      context(),
    ).state;
    const done = TandemBoard.landed(
      TandemBoard.launched(two, "b1", thread("b1")).state,
      "b1",
      "Done",
    );
    const merged = (from: string, into: string) =>
      TandemBoard.applyDecision(done, decision("d2", [{ kind: "merge", from, into }]), context());
    for (const [from, into] of [
      ["b1", "b2"],
      ["b2", "b1"],
    ] as const) {
      const { state, effects } = merged(from, into);
      expect(TandemBoard.mayDo(state, into, "send")).toBe("refused");
      expect(JSON.stringify(effects)).not.toContain("[Approved by the user]");
      expect(state.board.bubbles[0]?.approval).toMatchObject({ what: "The draft" });
    }
  });

  it("asks nothing for a clear instruction whose words can still change", () => {
    const heard = TandemBoard.applyDecision(
      TandemBoard.emptyState("fallback"),
      decision("d1", [
        { kind: "start", goal: "Send it", clear: { action: "send", what: "It", to: "Brian" } },
      ]),
      { ...context(), unsettled: 4 },
    );
    expect(heard.state.board.bubbles[0]?.approval).toBeUndefined();
    expect(TandemBoard.mayDo(heard.state, "b1", "send")).toBe("hearing");
    const settle = (settled: number, state = heard.state) =>
      TandemBoard.mayDo(
        TandemBoard.settle(state, { settled, endOf: () => settled }).state,
        "b1",
        "send",
      );
    const rewritten = (from: number) => settle(4, TandemBoard.rewritten(heard.state, from));
    expect([settle(3), settle(4), rewritten(3), rewritten(4)]).toEqual([
      "hearing",
      "approved",
      "refused",
      "approved",
    ]);
  });

  it("knows a deletion by what is deleted, as nobody receives it", () => {
    const step = (what: string) => ({ action: "delete" as const, what, to: "The Hub" });
    const both = TandemBoard.applyDecision(
      TandemBoard.emptyState("fallback"),
      decision("d1", [
        { kind: "start", goal: "Delete old-demo", clear: step("old-demo") },
        { kind: "start", goal: "Delete test-app", clear: step("test-app") },
        { kind: "start", goal: "Delete Old-Demo too", clear: step("Old-Demo") },
      ]),
      context(),
    ).state;
    const done = TandemBoard.did(both, "b1", 2, "delete");
    expect(TandemBoard.mayDo(done, "b2", "delete")).toBe("approved");
    expect(TandemBoard.mayDo(done, "b3", "delete")).toBe("refused");
  });

  it("never ends the thread of a task it only points at", () => {
    const state = TandemBoard.taskNews(
      TandemBoard.emptyState("fallback"),
      { id: "t-1", title: "Ship it", threadId: thread("work") },
      { status: "Finished", finding: "The thread finished" },
      now,
    );
    const popped = TandemBoard.applyDecision(
      state,
      decision("d1", [{ kind: "pop", bubbleId: "b1" }]),
      context(),
    );
    expect(kinds(popped)).toEqual(["log"]);
  });
});
