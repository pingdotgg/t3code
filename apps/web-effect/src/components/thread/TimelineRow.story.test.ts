import { ComposerContextId, MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { projectThreadSnapshot, ThreadRow, type WorkEntry } from "../../domain/thread/timeline.ts";
import { attachmentMessage, jfifFileMessage } from "../../domain/thread/timeline.test-fixtures.ts";
import * as Toast from "../../ui/Toast.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { ChatMarkdownEvents } from "../../lib/wordsMarkdown.ts";
import { McpAppEvent } from "./frames.ts";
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

describe("TimelineRow user message", () => {
  it.effect("a thread chip in the message's markdown opens that thread", () =>
    Effect.gen(function* () {
      const other = ThreadId.make("thread-2");
      const s = yield* Story.make(TimelineRow, {
        ...props,
        row: ThreadRow.UserMessage({
          id: "u1",
          messageId: "u1",
          runId: null,
          text: "See [Plan](t3-context://v1/thread/thread_plan)",
          createdAt: "",
          attachments: [],
          images: [],
          context: [
            {
              id: "thread_plan",
              kind: "thread",
              label: "Plan",
              detail: "",
              threadId: other,
              attachmentId: null,
              screenshot: null,
              annotation: null,
              review: null,
            },
          ],
          guest: null,
          attribution: null,
          sender: null,
          intent: "turn_start",
          unread: false,
          rewind: null,
        }),
      });
      s.send(
        TimelineRowMessage.EmittedMarkdown({
          event: ChatMarkdownEvents.PressedContextChip({
            contextId: "thread_plan",
            anchorId: "t3-context-chip-1",
          }),
        }),
      ).emitted(TimelineRowEvents.RequestedOpenThread({ threadId: other }));
    }),
  );

  it("copying the message carries its records, so a paste brings its chips back", () => {
    const record = {
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make("terminal_t-1"),
      label: "Terminal 1 line 3",
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
      lineStart: 3,
      lineEnd: 3,
      text: "npm ERR!",
    };
    const text = "See [Terminal 1 line 3](t3-context://v1/terminal/terminal_t-1)";
    const s = Story.start(TimelineRow, {
      ...props,
      environmentId: memoryEnvironmentId,
      row: ThreadRow.UserMessage({
        id: "u1",
        messageId: "m1",
        runId: null,
        text,
        createdAt: "",
        attachments: [],
        images: [],
        context: [],
        records: [record],
        guest: null,
        attribution: null,
        sender: null,
        intent: "turn_start",
        unread: false,
        rewind: null,
      }),
    });
    s.send(TimelineRowMessage.PressedCopy({ id: "u1", text, kind: "text" }));
    const args = s.pending.find((pending) => pending.command.name === "t3/thread/CopyText")?.command
      .args;
    const fragment =
      typeof args === "object" &&
      args !== null &&
      "fragment" in args &&
      typeof args.fragment === "string"
        ? args.fragment
        : null;
    assert.deepStrictEqual(decodeComposerContextFragment(fragment), {
      version: 1,
      source: { environmentId: memoryEnvironmentId, threadId, messageId: MessageId.make("m1") },
      records: [record],
    });
    for (const pending of s.pending) s.keepPending(pending.command);
  });
});

describe("TimelineRow assistant message", () => {
  it.effect("a reply names the response by its opening, as apps/web's", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimelineRow, {
        ...props,
        environmentId: memoryEnvironmentId,
        row: ThreadRow.AssistantMessage({
          id: "answer-1",
          messageId: "msg-answer",
          foldId: null,
          runId: null,
          text: "  Added clamp to src/math.ts.",
          streaming: false,
          createdAt: "",
          updatedAt: "",
          status: "completed",
          embedsResult: false,
          canFork: false,
        }),
      });
      s.send(TimelineRowMessage.PressedReply()).emitted(
        TimelineRowEvents.RequestedReply({
          citation: {
            version: 1,
            environmentId: memoryEnvironmentId,
            threadId,
            messageId: MessageId.make("msg-answer"),
            text: "Added clamp to src/math.ts.",
            start: 1,
            end: 28,
            prefix: " ",
            suffix: "",
          },
          itemId: TurnItemId.make("answer-1"),
          subagents: [],
        }),
      );
    }),
  );
});

describe("TimelineRow MCP app", () => {
  it.effect("hands the app's approved message and its full screen to the thread", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimelineRow, {
        ...props,
        row: ThreadRow.McpApp({
          id: "app-1",
          foldId: null,
          threadId,
          itemId: TurnItemId.make("item-app"),
          revision: "r1",
          server: "figma",
          appJson: "{}",
        }),
      });
      s.send(
        TimelineRowMessage.EmittedMcpApp({
          event: McpAppEvent.RequestedSendMessage({ text: "Make it blue" }),
        }),
      ).emitted(TimelineRowEvents.RequestedSendAppMessage({ text: "Make it blue" }));
      s.send(
        TimelineRowMessage.EmittedMcpApp({
          event: McpAppEvent.ChangedFullscreen({ fullscreen: true }),
        }),
      ).emitted(TimelineRowEvents.ChangedAppFullscreen({ rowId: "app-1", fullscreen: true }));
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

  it.effect("a file chip opens a JFIF photo sent with a generic type, as apps/web's", () =>
    Effect.gen(function* () {
      const photo = projectThreadSnapshot(jfifFileMessage).rows.find(
        (candidate) => candidate._tag === "UserMessage",
      )!;
      const s = yield* Story.make(TimelineRow, { ...props, row: photo });
      s.send(
        TimelineRowMessage.EmittedMarkdown({
          event: ChatMarkdownEvents.PressedContextChip({
            contextId: "file_photo",
            anchorId: "t3-context-chip-1",
          }),
        }),
      ).emitted(
        TimelineRowEvents.RequestedOpenAttachment({
          attachment: {
            attachmentId: "photo",
            name: "photo.jfif",
            mimeType: "image/jpeg",
            sizeBytes: 70,
          },
        }),
      );
    }),
  );
});
