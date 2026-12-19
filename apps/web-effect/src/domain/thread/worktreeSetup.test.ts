import { assert, it } from "@effect/vitest";
import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";

import { ThreadRow } from "./timeline.ts";
import { withWorktreeSetupRow } from "./worktreeSetup.ts";

const snapshot = (phase: WorktreeSetupSnapshot["phase"]): WorktreeSetupSnapshot => ({
  threadId: ThreadId.make("thread-1"),
  phase,
  startedAt: "2026-12-01T10:00:00.000Z",
  endedAt: null,
  branch: null,
  baseRef: null,
  worktreePath: null,
  setupScript: null,
  stages: [],
  error: null,
  sequence: 1,
});

const user = ThreadRow.UserMessage({
  id: "user-1",
  messageId: "msg-1",
  runId: null,
  text: "Fix the build",
  createdAt: "2026-12-01T10:00:00.000Z",
  attachments: [],
  images: [],
  context: [],
  guest: null,
  attribution: null,
  sender: null,
  intent: "turn_start",
  rewind: null,
  unread: false,
});
const working = ThreadRow.Working({
  id: "working:run-1",
  startedAt: "2026-12-01T10:00:00.000Z",
  compacting: false,
});

it("setup holds the turn under its message, then rides the working row once the agent starts", () => {
  const preparing = withWorktreeSetupRow([user, working], {
    snapshot: snapshot("running"),
    handedOff: false,
    blocksSend: false,
  });
  assert.deepStrictEqual(
    preparing.map((row) => row._tag),
    ["UserMessage", "Working", "WorktreeSetup"],
  );

  const background = withWorktreeSetupRow([user, working], {
    snapshot: snapshot("running"),
    handedOff: true,
    blocksSend: false,
  });
  assert.deepStrictEqual(
    background.map((row) => row._tag),
    ["UserMessage", "Working"],
  );
  const chip = background[1];
  assert.isTrue(chip?._tag === "Working" && chip.backgroundSetup?.phase === "running");
});
