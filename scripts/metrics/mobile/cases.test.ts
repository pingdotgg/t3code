import { expect, it } from "@effect/vitest";

import { coldReopenPainted, shouldStopReopenProfile } from "./cases.ts";

const timeline = (marks: ReadonlyArray<readonly [number, string]>) =>
  JSON.stringify({ marks: marks.map(([at, mark]) => ({ at, mark })) });

it("stops a reopen profile only at the milestone that case measures", () => {
  const listLive = timeline([
    [100, "js-start"],
    [300, "connection:e1:connected"],
    [400, "shell:e1:live"],
    [420, "thread:t1:synchronizing:10"],
  ]);
  expect(shouldStopReopenProfile("reopen-cold-thread", listLive, 1, { thread: "t1" })).toBe(false);
  expect(shouldStopReopenProfile("reopen-cold", listLive, 1, { thread: "t1" })).toBe(true);
  const threadFresh = timeline([
    [100, "js-start"],
    [300, "connection:e1:connected"],
    [400, "shell:e1:live"],
    [550, "thread:t1:live:10"],
  ]);
  expect(shouldStopReopenProfile("reopen-cold-thread", threadFresh, 1, { thread: "t1" })).toBe(
    true,
  );

  const warm = { origin: "app:active", afterAt: 1_000 } as const;
  const warmReconnecting = timeline([
    [100, "js-start"],
    [1_000, "app:background"],
    [2_000, "app:active"],
    [2_100, "connection:e1:connected"],
  ]);
  expect(shouldStopReopenProfile("reopen-warm", warmReconnecting, 1, warm)).toBe(false);
  const warmLive = timeline([
    [100, "js-start"],
    [1_000, "app:background"],
    [2_000, "app:active"],
    [2_100, "connection:e1:connected"],
    [2_250, "shell:e1:live"],
  ]);
  expect(shouldStopReopenProfile("reopen-warm", warmLive, 1, warm)).toBe(true);
});

it("holds a cold reopen round for its paint milestone after the data is live", () => {
  const fresh = {
    case: "reopen-cold-thread",
    round: 1,
    splashMs: 560,
    homeRowsMs: null,
    contentMs: null,
    connectedMs: 327,
    shellMs: 331,
    freshMs: 331,
  };
  expect(coldReopenPainted(fresh, "thread")).toBe(false);
  expect(coldReopenPainted({ ...fresh, contentMs: 1122 }, "thread")).toBe(true);
  expect(coldReopenPainted({ ...fresh, freshMs: null, homeRowsMs: 613 }, "home")).toBe(true);
});
