import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { projectThreadSnapshot, ThreadRow, type WorkEntry } from "../../domain/thread/timeline.ts";
import { attachmentMessage } from "../../domain/thread/timeline.test-fixtures.ts";
import * as Toast from "../../ui/Toast.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { TimelineRow, TimelineRowEvents, TimelineRowMessage } from "./TimelineRow.ts";

const threadId = ThreadId.make("thread-1");
const fetch = { threadId, itemId: TurnItemId.make("item-1"), revision: "r1" };

const entry: WorkEntry = {
  id: "cmd-1",
  createdAt: "",
  itemType: "command_execution",
  label: "Ran ls",
  detail: "",
  command: "ls",
  status: "completed",
  failed: false,
  action: "",
  output: "",
  fileName: "",
  diffStr: "",
  oldStr: "",
  newStr: "",
  additions: 0,
  deletions: 0,
  steps: [],
  answer: "",
  qa: [],
  links: [],
  fetch,
};

const props = {
  row: ThreadRow.WorkGroup({
    id: "group:cmd-1",
    foldId: null,
    summary: "Ran ls",
    hasFailure: false,
    live: false,
    kind: "command",
    entries: [entry],
  }),
  threadId,
  theme: "dark" as const,
  busy: false,
  findQuery: "",
  readOnly: false,
  guestShareId: null,
  timestampFormat: "locale" as const,
  cwd: "/repo",
};

describe("TimelineRow", () => {
  it.effect("reads an opened entry's full output and stops watching once it closes", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimelineRow, { ...props, environmentId: memoryEnvironmentId });
      assert.lengthOf(s.queries.details, 0);

      s.send(TimelineRowMessage.ToggledItem({ disclosure: "entry:cmd-1", open: true })).emitted(
        TimelineRowEvents.ToggledDisclosure(),
      );
      assert.deepStrictEqual(
        s.queries.details.map(({ args }) => args),
        [{ environmentId: memoryEnvironmentId, ...fetch }],
      );
      s.loaded("details", { environmentId: memoryEnvironmentId, ...fetch }, null);

      s.send(TimelineRowMessage.ToggledItem({ disclosure: "entry:cmd-1", open: false })).emitted(
        TimelineRowEvents.ToggledDisclosure(),
      );
      assert.lengthOf(s.queries.details, 0);
    }),
  );

  it.effect("reads nothing on the guest page, which has no environment", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimelineRow, props);
      s.send(TimelineRowMessage.ToggledItem({ disclosure: "entry:cmd-1", open: true })).emitted(
        TimelineRowEvents.ToggledDisclosure(),
      );
      assert.lengthOf(s.queries.details, 0);
    }),
  );

  it.effect("says a copy failed in a toast", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimelineRow, props);
      s.send(TimelineRowMessage.FailedCopyText({ kind: "text", message: "Denied" })).sent(
        Toast.Owner,
        Toast.add({
          id: "copy:group:cmd-1",
          variant: "error",
          title: "Failed to copy",
          description: "Denied",
        }),
      );
    }),
  );

  it.effect("reopens the plan's save dialog at the path it last saved to", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimelineRow, {
        ...props,
        row: ThreadRow.ProposedPlan({
          id: "plan-1",
          foldId: null,
          markdown: "# Ship it",
          streaming: false,
          status: "proposed",
        }),
      });
      s.send(TimelineRowMessage.PickedPlanAction({ action: "save" }));
      assert.isTrue(s.model.savingPlan);
      s.send(TimelineRowMessage.ClosedSavePlan({ lastPath: "docs/ship-it.md" }));
      assert.isFalse(s.model.savingPlan);
      assert.strictEqual(s.model.lastPlanPath, "docs/ship-it.md");
    }),
  );
});

describe("TimelineRow worktree preparation", () => {
  it.effect("a stopped preparation's Retry asks the thread to prepare that run again", () =>
    Effect.gen(function* () {
      const runId = RunId.make("run-setup");
      const s = yield* Story.make(TimelineRow, {
        ...props,
        row: ThreadRow.Divider({
          id: "interrupt-1",
          foldId: null,
          label: "Run interrupted",
          detail: "Worktree setup cancelled.",
          icon: "stop",
          threadId: null,
          actionLabel: "",
          retryRunId: runId,
        }),
      });
      s.send(TimelineRowMessage.PressedRetryWorkspacePreparation({ runId })).emitted(
        TimelineRowEvents.RequestedRetryWorkspacePreparation({ runId }),
      );
    }),
  );
});

describe("TimelineRow sent files", () => {
  const row = projectThreadSnapshot(attachmentMessage).rows.find(
    (candidate) => candidate._tag === "UserMessage",
  )!;
  const preview = TimelineRowMessage.PressedAttachment({
    attachmentId: "notes",
    name: "notes.pdf",
    download: false,
  });

  it.effect("a file's preview asks for the right panel's attachment tab, as apps/web's", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimelineRow, { ...props, row });
      s.send(preview).emitted(
        TimelineRowEvents.RequestedOpenAttachment({
          attachment: {
            attachmentId: "notes",
            name: "notes.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1_300_000,
          },
        }),
      );
    }),
  );
});
