import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import { CheckpointRef, RunId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";

import { resolveOpenInDiff } from "./openInDiff.ts";

const turn = (
  count: number,
  paths: ReadonlyArray<string>,
  truncated = false,
): ThreadCheckpointSummary => ({
  runId: RunId.make(`run-${count}`),
  checkpointTurnCount: count,
  checkpointRef: CheckpointRef.make(`ref-${count}`),
  status: "ready",
  files: paths.map((path) => ({ path, kind: "modified", additions: 1, deletions: 0 })),
  ...(truncated ? { filesTotal: { count: paths.length + 1, additions: 1, deletions: 0 } } : {}),
  assistantMessageId: null,
  completedAt: "2026-01-01T00:00:00.000Z",
});

it("opens a chat file link in the latest turn that changed it, as apps/web (#53194)", () => {
  const summaries = [turn(1, ["src/user.ts", "README.md"]), turn(2, ["src/user.ts"])];
  assert.deepStrictEqual(resolveOpenInDiff(summaries, "src/user.ts"), {
    path: "src/user.ts",
    scope: "turn:2",
  });
  // A bare name matches the one changed file ending with it.
  assert.deepStrictEqual(resolveOpenInDiff(summaries, "README.md"), {
    path: "README.md",
    scope: "turn:1",
  });
  assert.deepStrictEqual(resolveOpenInDiff(summaries, "user.ts"), {
    path: "src/user.ts",
    scope: "turn:2",
  });
  assert.isNull(resolveOpenInDiff(summaries, "src/other.ts"));
  // Two changed files share the name, or a newer turn's list is cut short: no guess.
  assert.isNull(resolveOpenInDiff([turn(1, ["a/user.ts", "b/user.ts"])], "user.ts"));
  assert.isNull(resolveOpenInDiff([...summaries, turn(3, ["lib/x.ts"], true)], "user.ts"));
});
