import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { RunId, WorkstreamDigest, WorkstreamEvidence } from "@t3tools/contracts";
import { placementEligible } from "@t3tools/client-runtime/mtalk/workstreams";
import { makeThreadFixture } from "../../test-fixtures";
import { workstreamThread } from "./model";

const decodeEvidence = Schema.decodeSync(WorkstreamEvidence);
const decodeDigest = Schema.decodeSync(WorkstreamDigest);
it("places a completed shell only after both evidence and a digest arrive", () => {
  const shell = makeThreadFixture({
    latestRun: {
      runId: RunId.make("run"),
      status: "completed",
      requestedAt: "2026-12-07T12:00:00Z",
      startedAt: "2026-12-07T12:00:00Z",
      assistantMessageId: null,
      completedAt: "2026-12-07T12:00:00Z",
    },
  });
  const ref = { environmentId: shell.environmentId, threadId: shell.id };
  const evidence = decodeEvidence({ ...ref, scheduled: false });
  const digest = decodeDigest({
    ...ref,
    title: shell.title,
    messageCount: 7,
    latestMessageId: "m7",
    firstUser: "Goal",
    lastUser: "Goal",
    ownerMessages: [],
    lastAssistant: "Done",
    finished: true,
  });
  for (const [rows, digests, eligible] of [
    [[], [], false],
    [[evidence], [], false],
    [[], [digest], false],
    [[evidence], [digest], true],
  ] as const) {
    const thread = workstreamThread(shell, [], rows, digests, 0, new Set(), [shell]);
    expect(placementEligible(thread, 0)).toBe(eligible);
    if (eligible) expect(thread.messageCount).toBe(7);
  }
});
