import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  type ClosedView,
  closedViewKey,
  closedViewsFrom,
  planNextReopen,
  type ReopenOwnerState,
  rememberClosedViews,
} from "./closedViews.ts";

const owner = {
  _tag: "Thread" as const,
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("thread-1"),
};
const tab = (id: string): ClosedView => {
  const view = {
    _tag: "PanelTab" as const,
    owner,
    surface: { id, kind: "files" as const, path: "", revealLine: 0 },
  };
  return { ...view, id: closedViewKey(view) };
};

const live: ReopenOwnerState = {
  environmentKnown: true,
  catalogReady: true,
  ownerExists: true,
  sideChatExists: true,
  shellLive: true,
  alreadyOpen: false,
};

describe("closed views", () => {
  it("keeps the newest first, one entry per view, twenty at most, as apps/web", () => {
    const many = Array.from({ length: 25 }, (_, index) => tab(`files-${index}`));
    const list = rememberClosedViews([], many);
    assert.lengthOf(list, 20);
    assert.strictEqual(list[0]?.id, tab("files-24").id);
    const again = rememberClosedViews(list, [tab("files-10")]);
    assert.lengthOf(again, 20);
    assert.strictEqual(again[0]?.id, tab("files-10").id);
    assert.strictEqual(again.filter((view) => view.id === tab("files-10").id).length, 1);
  });

  it("plans as apps/web: gone computers and open tabs are dropped, missing owners passed over", () => {
    const [gone, open, missing, next] = ["gone", "open", "missing", "next"].map(tab);
    const states = new Map<string, ReopenOwnerState>([
      [gone!.id, { ...live, environmentKnown: false }],
      [open!.id, { ...live, alreadyOpen: true }],
      [missing!.id, { ...live, ownerExists: false }],
      [next!.id, live],
    ]);
    const plan = planNextReopen([gone!, open!, missing!, next!], (view) => states.get(view.id)!);
    assert.deepStrictEqual(
      plan.drop.map((view) => view.id),
      [gone!.id, open!.id],
    );
    assert.strictEqual(plan.restore?.id, next!.id);
    // An owner whose list has not loaded stops the plan, so nothing is passed over by mistake.
    const waiting = planNextReopen([missing!, next!], (view) =>
      view.id === missing!.id ? { ...live, ownerExists: false, shellLive: false } : live,
    );
    assert.isNull(waiting.restore);
  });

  it("reads what was saved leniently: an entry it cannot read is dropped, not the list", () => {
    const kept = tab("files");
    const read = closedViewsFrom([
      { _tag: "PanelTab", id: "old", owner, surface: { kind: "workflow-run" } },
      "garbage",
      JSON.parse(JSON.stringify(kept)),
    ]);
    assert.deepStrictEqual(read, [kept]);
  });
});
