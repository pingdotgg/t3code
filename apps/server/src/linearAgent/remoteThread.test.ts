import { assert, it } from "@effect/vitest";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

import { MIRRORED_ITEM_TYPES } from "./threadMirror.ts";
import { snapshotToHostThread } from "./remoteThread.ts";

const projection = {
  thread: {
    projectId: "project-w",
    pullRequests: [{ url: "https://github.com/acme/j4code/pull/1" }],
  },
  runs: [{ id: "run-1" }, { id: "run-2" }],
  turnItems: [
    { id: "i3", type: "reasoning", runId: "run-2", ordinal: 3 },
    { id: "i1", type: "reasoning", runId: "run-1", ordinal: 1 },
    { id: "i2", type: "not_mirrored", runId: "run-1", ordinal: 2 },
    { id: "i4", type: "reasoning", runId: null, ordinal: 4 },
  ],
  runtimeRequests: [{ id: "req-1" }],
} as unknown as OrchestrationV2ThreadProjection;

it("reads a relay snapshot like the local host reads a thread", () => {
  const thread = snapshotToHostThread(projection, MIRRORED_ITEM_TYPES);
  assert.strictEqual(thread.projectId, "project-w");
  assert.deepStrictEqual(
    thread.items.map((item) => item.id),
    ["i1", "i3"],
  );
  assert.deepStrictEqual(thread.pullRequestUrls, ["https://github.com/acme/j4code/pull/1"]);
  assert.strictEqual(thread.requests.length, 1);
  assert.strictEqual(thread.runs.length, 2);
  assert.isTrue(thread.issueLinked);
});

it("loads items only of the runs the mirror still needs", () => {
  const thread = snapshotToHostThread(projection, MIRRORED_ITEM_TYPES, (run) => run.id === "run-2");
  assert.deepStrictEqual(
    thread.items.map((item) => item.id),
    ["i3"],
  );
  assert.strictEqual(thread.runs.length, 2);
});
