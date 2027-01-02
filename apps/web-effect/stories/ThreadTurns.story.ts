import { AuthOrchestrationOperateScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import {
  CheckpointId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";
import { OrchestrationV2ContextTransfer } from "@t3tools/contracts/orchestrationV2";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
import { codex, provider, replay, thread } from "../testkit/FakeServer.ts";
import { CODEX_ENCODED } from "../testkit/fixtures/ServerData.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { showWholeLists } from "../testkit/Viewport.ts";
import { edited, editorChips, editorValue } from "../testkit/ComposerHost.ts";
import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { responseContextRecord } from "../src/domain/composer/composerLogic.ts";

const THREAD = "thread-1";
/** The PNG signature: enough for an image to read as one. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const clampNotes = {
  type: "file" as const,
  id: ChatAttachmentId.make("clamp-notes"),
  name: "clamp.txt",
  mimeType: "text/plain",
  sizeBytes: 12,
};

/**
 * The clamp turn, its prompt carrying a file, its first command holding the work the server
 * deferred behind it.
 */
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const deferredClampTurn = {
  ...clampTurn,
  messages: clampTurn.messages.map((message) =>
    message.id === "msg-user" ? { ...message, attachments: [clampNotes] } : message,
  ),
  visibleTurnItems: clampTurn.visibleTurnItems.map((row) =>
    row.sourceItemId === "cmd-1"
      ? {
          ...row,
          item: { ...row.item, deferredWork: { cursor: "work-1", itemCount: 1, lastOrdinal: 2 } },
        }
      : row.sourceItemId === "user-1"
        ? { ...row, item: { ...row.item, attachments: [clampNotes] } }
        : row,
  ),
};

/** The whole app on the clamp thread, which runs in an isolated worktree. */
const clampApp = Layer.merge(
  makePlayApp({
    url: `/local/${THREAD}`,
    primary: {
      shell: {
        threads: [
          thread({
            id: THREAD,
            projectId: "proj-1",
            title: "Timeline thread",
            worktreePath: "/repo/.t3/worktrees/clamp",
          }),
        ],
      },
      threads: {
        timelines: {
          [THREAD]: {
            projection: deferredClampTurn,
            work: {
              "work-1": {
                items: [
                  Timeline.item(THREAD, 1, {
                    id: "cmd-deferred",
                    type: "command_execution",
                    input: "npm test",
                    output: "ok",
                    exitCode: 0,
                  }),
                ],
              },
            },
          },
        },
      },
      attachments: { held: { "clamp-notes": "hello world!" } },
    },
  }),
  ImageLightbox.layer,
);

it.effect(
  "a finished turn opens its folded work, forks a response, rewinds with its files, and drops a queued message",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.expect(Locator.text("npm test", { exact: false })).toBeAbsent();

      // The fold's work loads from the server when it opens, joining the turn's commands.
      yield* play.click(HtmlLocator.role("button", { name: "Worked for 3s" }));
      yield* play.expect(Locator.text("Ran 3 commands", { exact: false })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Fork from this response" }));
      const fork = server.commands.log.find((command) => command.type === "thread.fork");
      assert.deepStrictEqual(fork?.type === "thread.fork" ? fork.sourcePoint : null, {
        type: "run",
        runId: RunId.make("run-1"),
      });

      // The fork opens; its source is a row away.
      const router = yield* Router.Router;
      assert.strictEqual(
        router.location().url,
        `/local/${fork?.type === "thread.fork" ? fork.targetThreadId : ""}`,
      );
      yield* router.navigate(`/local/${THREAD}`);
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Edit from here" }));
      yield* play.click(HtmlLocator.role("button", { name: "Revert files too" }));
      // The prompt comes back to the composer with its file.
      yield* play.expect(HtmlLocator.role("button", { name: "Remove clamp.txt" })).toExist();
      const rollback = server.commands.log.find(
        (command) => command.type === "checkpoint.rollback",
      );
      assert.deepStrictEqual(
        rollback?.type === "checkpoint.rollback"
          ? [rollback.checkpointId, rollback.restoreFiles]
          : null,
        [CheckpointId.make("cp-start"), true],
      );

      yield* play.expect(HtmlLocator.role("region", { name: "1 queued message" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Remove queued message" }));
      yield* play.expect(HtmlLocator.role("region", { name: "1 queued message" })).toBeAbsent();
      assert.strictEqual(
        server.threads.projection(THREAD)?.runs.find((run) => run.id === "run-2")?.status,
        "cancelled",
      );
    }).pipe(Effect.provide(clampApp)),
);

const repliedTo = responseContextRecord({
  citation: {
    version: 1,
    environmentId: PRIMARY_ENVIRONMENT_ID,
    threadId: ThreadId.make(THREAD),
    messageId: MessageId.make("msg-earlier"),
    text: "Use a helper",
    start: 0,
    end: 12,
    prefix: "",
    suffix: "",
  },
  itemId: TurnItemId.make("item:earlier"),
  subagents: [],
});

it.effect("Edit from here keeps the response the message replied to, as apps/web (#65054)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Edit from here" }));
    yield* play.click(HtmlLocator.role("button", { name: "Revert files too" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Cancel reply" })).toExist();
    // The reply shows above the composer, not as a chip in the text.
    assert.strictEqual(yield* editorValue, "Add a clamp helper");
  }).pipe(
    Effect.provide(
      Layer.merge(
        makePlayApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [
                thread({
                  id: THREAD,
                  projectId: "proj-1",
                  title: "Timeline thread",
                  worktreePath: "/repo/.t3/worktrees/clamp",
                }),
              ],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...clampTurn,
                    messages: clampTurn.messages.map((message) =>
                      message.id === "msg-user"
                        ? {
                            ...message,
                            text: `${formatComposerContextReference(repliedTo)} ${message.text}`,
                            context: { version: 1 as const, records: [repliedTo] },
                          }
                        : message,
                    ),
                  },
                },
              },
            },
          },
        }),
        ImageLightbox.layer,
      ),
    ),
  ),
);

const rewoundShot = {
  type: "image" as const,
  id: ChatAttachmentId.make("rewound-shot"),
  name: "preview-annotation-button.png",
  mimeType: "image/png",
  sizeBytes: 8,
};
const rewoundNote: ComposerContextRecord = {
  version: 1,
  contextId: ComposerContextId.make("preview-annotation_button"),
  label: "Button",
  kind: "preview-annotation",
  annotationId: "button",
  pageUrl: "http://localhost:3000/",
  pageTitle: "Home",
  comment: "Make this button blue",
  targetSummary: "",
  styleChanges: [],
  screenshotContextId: ComposerContextId.make("image-rewound-shot"),
};

it.effect(
  "Edit from here brings back a preview annotation with its screenshot, as apps/web (#65054)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Edit from here" }));
      yield* play.click(HtmlLocator.role("button", { name: "Revert files too" }));
      yield* play.expect(HtmlLocator.label("Message", { exact: false })).toExist();
      assert.include(yield* editorValue, formatComposerContextReference(rewoundNote));
      // The screenshot goes back hidden, with its annotation, so it has no tile of its own.
      yield* play
        .expect(HtmlLocator.role("button", { name: "Remove preview-annotation-button.png" }))
        .toBeAbsent();

      // The queued turn behind it still runs, so the edit goes as a steer.
      yield* play.click(HtmlLocator.role("button", { name: "Steer message" }));
      const resent = server.commands.messages().at(-1);
      const records = resent?.context?.records ?? [];
      const note = records.find((record) => record.kind === "preview-annotation");
      const shot = records.find(
        (record) =>
          note !== undefined &&
          "screenshotContextId" in note &&
          record.contextId === note.screenshotContextId,
      );
      assert.strictEqual(note?.label, "Button");
      assert.isDefined(shot);
      assert.deepStrictEqual(
        resent?.attachments?.map((attachment) => attachment.name),
        ["preview-annotation-button.png"],
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          makePlayApp({
            url: `/local/${THREAD}`,
            primary: {
              shell: {
                threads: [
                  thread({
                    id: THREAD,
                    projectId: "proj-1",
                    title: "Timeline thread",
                    worktreePath: "/repo/.t3/worktrees/clamp",
                  }),
                ],
              },
              threads: {
                timelines: {
                  [THREAD]: {
                    projection: {
                      ...clampTurn,
                      messages: clampTurn.messages.map((message) =>
                        message.id === "msg-user"
                          ? {
                              ...message,
                              text: `${message.text} ${formatComposerContextReference(rewoundNote)}`,
                              attachments: [rewoundShot],
                              context: {
                                version: 1 as const,
                                records: [
                                  {
                                    version: 1,
                                    contextId: ComposerContextId.make("image-rewound-shot"),
                                    label: rewoundShot.name,
                                    kind: "image",
                                    attachmentId: rewoundShot.id,
                                    name: rewoundShot.name,
                                    mimeType: rewoundShot.mimeType,
                                    sizeBytes: rewoundShot.sizeBytes,
                                  },
                                  rewoundNote,
                                ],
                              },
                            }
                          : message,
                      ),
                      visibleTurnItems: clampTurn.visibleTurnItems.map((row) =>
                        row.sourceItemId === "user-1" && row.item.type === "user_message"
                          ? {
                              ...row,
                              item: {
                                ...row.item,
                                text: `${row.item.text} ${formatComposerContextReference(rewoundNote)}`,
                                attachments: [rewoundShot],
                              },
                            }
                          : row,
                      ),
                    },
                  },
                },
              },
              attachments: { held: { "rewound-shot": PNG_BYTES } },
            },
          }),
          ImageLightbox.layer,
        ),
      ),
    ),
);

const queuedShot = {
  type: "image" as const,
  id: ChatAttachmentId.make("queued-shot"),
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 2_048,
};
const queuedNotes = {
  type: "file" as const,
  id: ChatAttachmentId.make("queued-notes"),
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 12,
};

const queuedPrompt = (ordinal: number, messageId: string, runId: string, text: string) =>
  Timeline.item(THREAD, ordinal, {
    id: `pending-${messageId}`,
    type: "user_message",
    runId,
    messageId,
    inputIntent: "queued_turn",
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    status: "pending",
    startedAt: null,
    completedAt: null,
  }).item;

/** The clamp turn with two messages queued behind it, the first holding a picture and notes. */
const twoQueued = {
  ...clampTurn,
  runs: [
    ...clampTurn.runs,
    Timeline.run(THREAD, "run-3", 3, "queued", "msg-ship", { queuePosition: 2 }),
  ],
  messages: [
    ...clampTurn.messages.map((message) =>
      message.id === "msg-queued"
        ? { ...message, attachments: [queuedShot, queuedNotes] }
        : message,
    ),
    Timeline.userMessage(THREAD, "msg-ship", "run-3", "Then ship it"),
  ],
  // Each queued message's prompt waits as a pending item until its run starts.
  turnItems: [
    ...clampTurn.visibleTurnItems.map((row) => row.item),
    queuedPrompt(20, "msg-queued", "run-2", "Then write the tests"),
    queuedPrompt(21, "msg-ship", "run-3", "Then ship it"),
  ],
};

const queueApp = (transport?: (host: FakeHost) => void) =>
  Layer.merge(
    makePlayApp({
      url: `/local/${THREAD}`,
      primary: {
        ...(transport === undefined ? {} : { transport }),
        threads: { timelines: { [THREAD]: { projection: twoQueued } } },
        attachments: { held: { "queued-shot": PNG_BYTES, "queued-notes": "my notes" } },
      },
    }),
    ImageLightbox.layer,
  );

const queuedRow = (position: number) =>
  HtmlLocator.role("listitem", { name: `Queued message ${position} of 2, not sent` });

it.effect(
  "the queue reorders, edits a message's attachments, and Mod+Shift+Enter skips the one being edited [#49140, #50351]",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const queuedRuns = () =>
        (server.threads.projection(THREAD)?.runs ?? [])
          .filter((run) => run.status === "queued")
          .map((run): [string, number | null | undefined] => [run.id, run.queuePosition]);
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(
          Locator.inside(queuedRow(1), Locator.text("Then write the tests", { exact: false })),
        )
        .toExist();

      // An operator moves a queued message down and back up; the server gives it a new place.
      yield* play.click(
        Locator.inside(queuedRow(1), HtmlLocator.role("button", { name: "Move down" })),
      );
      yield* play
        .expect(Locator.inside(queuedRow(1), Locator.text("Then ship it", { exact: false })))
        .toExist();
      assert.deepStrictEqual(queuedRuns(), [
        ["run-2", 3],
        ["run-3", 2],
      ]);
      yield* play.click(
        Locator.inside(queuedRow(2), HtmlLocator.role("button", { name: "Move up" })),
      );
      yield* play
        .expect(
          Locator.inside(queuedRow(1), Locator.text("Then write the tests", { exact: false })),
        )
        .toExist();

      // Editing keeps the picture, drops the notes and saves the message.
      yield* play.click(
        Locator.inside(queuedRow(1), HtmlLocator.role("button", { name: "Edit queued message" })),
      );
      yield* play.expect(HtmlLocator.label("Queued message attachments")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Remove notes.txt" }));
      yield* play.click(HtmlLocator.role("button", { name: "Update queued message" }));
      yield* play.expect(HtmlLocator.label("Queued message attachments")).toBeAbsent();
      assert.deepStrictEqual(
        server.threads
          .projection(THREAD)
          ?.messages.find((message) => message.id === "msg-queued")
          ?.attachments.map((attachment) => attachment.name),
        ["shot.png"],
      );

      // Send-first does nothing while a queued message is being edited.
      const sendFirst = play.press("Enter", {
        shift: true,
        ...(isMacPlatform(globalThis.navigator?.platform ?? "") ? { meta: true } : { ctrl: true }),
      });
      const starts = () =>
        server.commands.log.filter(
          (command) => command.type === "queue.resume" || command.type === "queued-run.start",
        ).length;
      yield* play.click(
        Locator.inside(queuedRow(1), HtmlLocator.role("button", { name: "Edit queued message" })),
      );
      yield* play.expect(Locator.text("Editing in the composer", { exact: false })).toExist();
      yield* sendFirst;
      assert.strictEqual(starts(), 0);
      yield* play.click(
        Locator.inside(
          HtmlLocator.role("region", { name: "2 queued messages" }),
          HtmlLocator.role("button", { name: "Cancel editing queued message" }),
        ),
      );
      yield* sendFirst;
      assert.strictEqual(starts(), 1);
      // The started message's prompt is its pending item, joined to the turn where it waited.
      assert.deepStrictEqual(
        server.threads
          .projection(THREAD)
          ?.turnItems.filter(
            (item) => item.type === "user_message" && item.messageId === "msg-queued",
          )
          .map((item) => [item.id, item.ordinal, item.status]),
        [["pending-msg-queued", 20, "completed"]],
      );
      yield* play.expect(Locator.text("Then write the tests", { exact: false })).toExist();
      yield* showWholeLists;
      yield* play.expect(HtmlLocator.role("region", { name: "1 queued message" })).toExist();
      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role("region", { name: "1 queued message" }),
            Locator.text("Then ship it", { exact: false }),
          ),
        )
        .toExist();
      assert.deepStrictEqual(queuedRuns(), [["run-3", 2]]);
    }).pipe(Effect.provide(queueApp())),
);

it.effect(
  "an open queued edit keeps its typed text when another queued message asks to be edited, as apps/web (#69525)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(
        Locator.inside(queuedRow(1), HtmlLocator.role("button", { name: "Edit queued message" })),
      );
      yield* play.expect(Locator.text("Editing in the composer", { exact: false })).toExist();
      yield* play.mounted(MountPromptEditor, edited("changed"));
      yield* play
        .expect(
          Locator.inside(queuedRow(2), HtmlLocator.role("button", { name: "Edit queued message" })),
        )
        .toBeDisabled();
      // The edit-last shortcut leaves the open edit alone too.
      yield* play.press("ArrowUp", { alt: true });
      assert.strictEqual(yield* editorValue, "changed");
    }).pipe(Effect.provide(queueApp())),
);

/** The queued message also carries terminal output and a preview note on its picture. */
const queuedContext: { readonly version: 1; readonly records: Array<ComposerContextRecord> } = {
  version: 1,
  records: [
    {
      version: 1,
      contextId: ComposerContextId.make("image-shot"),
      label: "shot.png",
      kind: "image",
      attachmentId: "queued-shot",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 2_048,
    },
    {
      version: 1,
      contextId: ComposerContextId.make("terminal-build"),
      label: "Terminal 1 lines 1-2",
      kind: "terminal",
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 2,
      text: "vp test\n1 failed",
    },
    {
      version: 1,
      contextId: ComposerContextId.make("preview-note"),
      label: "Header",
      kind: "preview-annotation",
      annotationId: "note-1",
      pageUrl: "http://localhost:3000/",
      pageTitle: "Home",
      comment: "Make it bigger",
      targetSummary: "h1",
      styleChanges: [],
      screenshotContextId: ComposerContextId.make("image-shot"),
    },
  ],
};

/** The queue, its first message citing `cited` in its text and carrying `context`. */
const citingQueue = (
  context: { readonly version: 1; readonly records: ReadonlyArray<ComposerContextRecord> },
  cited: ReadonlyArray<ComposerContextRecord>,
  lead = "",
) => {
  const text = `${lead}Then write the tests ${cited.map((record) => formatComposerContextReference(record)).join(" ")}`;
  return {
    ...twoQueued,
    messages: twoQueued.messages.map((message) =>
      message.id === "msg-queued" ? { ...message, text, context } : message,
    ),
    turnItems: twoQueued.turnItems.map((item) =>
      item.type === "user_message" && item.messageId === "msg-queued" ? { ...item, text } : item,
    ),
  };
};
const citedRecords = (ids: ReadonlyArray<string>) =>
  queuedContext.records.filter((record) => ids.includes(record.contextId));

it.effect(
  "a queued edit keeps the message's terminal output and preview note, and forgets a removed screenshot, as apps/web (#65359)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(
        Locator.inside(queuedRow(1), HtmlLocator.role("button", { name: "Edit queued message" })),
      );
      yield* play.expect(HtmlLocator.label("Queued message attachments")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Remove shot.png" }));
      yield* play.click(HtmlLocator.role("button", { name: "Update queued message" }));
      yield* play.expect(HtmlLocator.label("Queued message attachments")).toBeAbsent();
      const records = server.threads
        .projection(THREAD)
        ?.messages.find((message) => message.id === "msg-queued")?.context?.records;
      assert.deepStrictEqual(
        records?.map((record) => [String(record.contextId), "screenshotContextId" in record]),
        [
          ["terminal-build", false],
          ["preview-note", false],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          makePlayApp({
            url: `/local/${THREAD}`,
            primary: {
              threads: {
                timelines: {
                  [THREAD]: {
                    projection: citingQueue(
                      queuedContext,
                      citedRecords(["terminal-build", "preview-note"]),
                    ),
                  },
                },
              },
              attachments: { held: { "queued-shot": PNG_BYTES, "queued-notes": "my notes" } },
            },
          }),
          ImageLightbox.layer,
        ),
      ),
    ),
);

const queuedMention = threadContextRecord(
  { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-other") },
  "Other work",
);

it.effect(
  "a queued edit loads the message's excerpts, notes, mentions and reply as chips, and a deleted chip leaves its record behind, as apps/web (#65359)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(
        Locator.inside(queuedRow(1), HtmlLocator.role("button", { name: "Edit queued message" })),
      );
      yield* play.expect(HtmlLocator.role("button", { name: "Cancel reply" })).toExist();
      const value = yield* editorValue;
      // The reply shows above the composer, not as a chip in the text.
      assert.notInclude(value, repliedTo.contextId);
      const chips = (yield* editorChips).map((record) => record.contextId);
      for (const id of ["terminal-build", "preview-note", queuedMention.contextId]) {
        assert.include(chips, id);
      }
      // Deleting the terminal chip drops its record from the message.
      const terminalChip = formatComposerContextReference(citedRecords(["terminal-build"])[0]!);
      yield* play.mounted(MountPromptEditor, edited(value.replace(` ${terminalChip}`, "")));
      yield* play.click(HtmlLocator.role("button", { name: "Update queued message" }));
      yield* play.expect(HtmlLocator.label("Queued message attachments")).toBeAbsent();
      const saved = server.threads
        .projection(THREAD)
        ?.messages.find((message) => message.id === "msg-queued");
      assert.deepStrictEqual(
        (saved?.context?.records ?? [])
          .filter((record) => record.kind !== "image" && record.kind !== "file")
          .map((record) => String(record.contextId))
          .toSorted(),
        ["preview-note", queuedMention.contextId, repliedTo.contextId].toSorted(),
      );
      assert.isTrue(saved?.text.startsWith(formatComposerContextReference(repliedTo)));
    }).pipe(
      Effect.provide(
        Layer.merge(
          makePlayApp({
            url: `/local/${THREAD}`,
            primary: {
              threads: {
                timelines: {
                  [THREAD]: {
                    projection: citingQueue(
                      {
                        version: 1,
                        records: [...queuedContext.records, queuedMention, repliedTo],
                      },
                      [...citedRecords(["terminal-build", "preview-note"]), queuedMention],
                      `${formatComposerContextReference(repliedTo)} `,
                    ),
                  },
                },
              },
              attachments: { held: { "queued-shot": PNG_BYTES, "queued-notes": "my notes" } },
            },
          }),
          ImageLightbox.layer,
        ),
      ),
    ),
);

it.effect("a viewer who can't operate the thread gets no queue moves [#50351]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play
      .expect(Locator.inside(queuedRow(1), Locator.text("Then write the tests", { exact: false })))
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Move up" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Move down" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      queueApp((host) =>
        host.setGrantedScopes(
          AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationOperateScope),
        ),
      ),
    ),
  ),
);

const guestShot = {
  type: "image" as const,
  id: ChatAttachmentId.make("guest-shot"),
  name: "guest.png",
  mimeType: "image/png",
  sizeBytes: 8,
};

/** The clamp thread shared with Sam, whose message with a picture waits for the owner. */
const guestApp = Layer.merge(
  makePlayApp({
    url: `/local/${THREAD}`,
    primary: {
      threads: {
        timelines: {
          [THREAD]: {
            projection: clampTurn,
            record: {
              guestShare: {
                id: GuestShareId.make("share-1"),
                host: "guest.example.test",
                createdAt: "2026-01-01T00:00:00.000Z",
                expiresAt: "2999-01-01T00:00:00.000Z",
                guestName: "Sam",
                messages: [
                  {
                    id: GuestMessageId.make("guest-1"),
                    text: "Can you add a test?",
                    status: "pending",
                    submittedAt: "2026-01-01T00:01:00.000Z",
                    attachments: [guestShot, queuedNotes],
                  },
                ],
              },
            },
          },
        },
      },
      attachments: { held: { "guest-shot": PNG_BYTES } },
    },
  }),
  ImageLightbox.layer,
);

it.effect(
  "the owner adds a waiting guest message's picture to chat, sends the message, and stops sharing",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const share = () => server.threads.projection(THREAD)?.thread.guestShare ?? null;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Sam is a guest", { exact: false })).toExist();
      yield* play.expect(Locator.text("Can you add a test?", { exact: false })).toExist();

      // The waiting message's picture previews and adds to chat, as a timeline picture does.
      yield* play.expect(HtmlLocator.role("button", { name: "Preview notes.txt" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Preview guest.png" }));
      yield* play.click(HtmlLocator.role("button", { name: "Add to chat" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Remove guest.png" })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Send message from Sam" }));
      const sent = server.commands.messages().at(-1);
      assert.strictEqual(sent?.guestMessageId, GuestMessageId.make("guest-1"));
      assert.strictEqual(share()?.messages[0]?.status, "sent");

      yield* play.click(HtmlLocator.role("button", { name: "Stop sharing" }));
      yield* play.expect(Locator.text("Sam is a guest", { exact: false })).toBeAbsent();
      assert.isNull(share());
    }).pipe(Effect.provide(guestApp)),
);

it.effect(
  "a command the provider kept only a preview of says so and copies its log path, as apps/web (#63660)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Worked for 3s" }));
      yield* play.click(Locator.text("Ran 2 commands", { exact: false }));
      yield* play.click(Locator.text("ls src", { exact: false }));
      yield* play.expect(Locator.text("Output truncated", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Copy log path" })).toExist();
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...clampTurn,
                    visibleTurnItems: clampTurn.visibleTurnItems.map((row) =>
                      row.sourceItemId === "cmd-1" && row.item.type === "command_execution"
                        ? { ...row, item: { ...row.item, savedOutputPath: "/tmp/claude/ls.log" } }
                        : row,
                    ),
                  },
                },
              },
            },
          },
        }),
      ),
    ),
);

const decodeTransfer = Schema.decodeSync(OrchestrationV2ContextTransfer);

it.effect(
  "a fork merged back into the thread says so on the thread at once, as apps/web (#63806)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play
        .expect(
          Locator.text("Context merged back. Your next message will include it.", { exact: false }),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...clampTurn,
                    contextTransfers: [
                      decodeTransfer({
                        id: "transfer-1",
                        type: "merge_back",
                        sourceThreadId: "fork-1",
                        targetThreadId: THREAD,
                        sourcePoint: { threadId: "fork-1" },
                        basePoint: null,
                        sourceProviderInstanceId: null,
                        targetProviderInstanceId: null,
                        targetRunId: null,
                        status: "pending",
                        resolution: null,
                        createdBy: "user",
                        error: null,
                        createdAt: Timeline.at(0),
                        updatedAt: Timeline.at(0),
                        consumedAt: null,
                      }),
                    ],
                  },
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a subagent's account badge tells two accounts with the same initials apart, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: /Worked for/ }));
      // "Codex Main" and "Codex Mobile" are both CM, so each takes letters of its own.
      const subagent = HtmlLocator.role("button", { name: /^Open Subagent/ });
      yield* play.expect(Locator.inside(subagent, Locator.text("MA", { exact: true }))).toExist();
      yield* play
        .expect(Locator.inside(subagent, Locator.text("CM", { exact: true })))
        .toHaveCount(0);
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: `/local/${THREAD}`,
          primary: {
            serverConfig: {
              providers: [
                replay,
                provider({ ...CODEX_ENCODED, displayName: "Codex Main" }),
                provider({
                  ...CODEX_ENCODED,
                  instanceId: "codex_mobile",
                  driver: "codex",
                  displayName: "Codex Mobile",
                }),
              ],
            },
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Release notes" })],
            },
            threads: { timelines: { [THREAD]: { projection: Turns.subagentMessage } } },
          },
        }),
      ),
    ),
);

it.effect(
  "a subagent's right-click menu opens it in the side panel or the main view, as apps/web (#66789)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const subagent = HtmlLocator.role("button", { name: /^Open (Subagent|Clamp audit)/ });
      const pointer = {
        button: 2,
        x: 40,
        y: 40,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      };
      yield* play.click(HtmlLocator.role("button", { name: /Worked for/ }));
      yield* play.fire(subagent, "contextmenu", pointer);
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Open in side panel" })).toExist();
      yield* play.click(HtmlLocator.role("menuitem", { name: "Open in main view" }));
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Open in side panel" })).toBeAbsent();
      assert.match(router.location().url, new RegExp(`/local/${Turns.SUBAGENT}`));
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [
                thread({ id: THREAD, projectId: "proj-1", title: "Release notes" }),
                thread({
                  id: Turns.SUBAGENT,
                  projectId: "proj-1",
                  title: "Clamp audit",
                  lineage: {
                    rootThreadId: THREAD,
                    parentThreadId: THREAD,
                    relationshipToParent: "subagent",
                  },
                }),
              ],
            },
            threads: { timelines: { [THREAD]: { projection: Turns.subagentMessage } } },
          },
        }),
      ),
    ),
);

it.effect(
  "a running subagent's timer counts on its host's clock when this device's differs, as apps/web (#66297)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* TestClock.adjust("1 second");
      // Started at 12:00:01 by the host, whose clock now reads 12:02:06.
      yield* play.expect(Locator.text("2m 05s")).toExist();
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: `/local/${THREAD}`,
          primary: {
            serverConfig: { serverTime: "2026-11-01T12:02:05.000Z" },
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Release notes" })],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...Turns.subagentMessage,
                    runs: [Turns.run("run-1", 1, "running", "msg-attachments")],
                    visibleTurnItems: Turns.subagentMessage.visibleTurnItems.map((entry) =>
                      entry.item.type === "subagent"
                        ? Turns.item(1, {
                            id: "subagent-1",
                            type: "subagent",
                            subagentId: "subagent-1",
                            origin: "provider_native",
                            driver: "codex",
                            providerInstanceId: "codex",
                            childThreadId: Turns.SUBAGENT,
                            prompt: "Check clamp's bounds",
                            result: null,
                            status: "running",
                            completedAt: null,
                          })
                        : entry,
                    ),
                  },
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a queued message edited while a turn runs can still pick another agent, as apps/web [#69900]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(
        Locator.inside(queuedRow(1), HtmlLocator.role("button", { name: "Edit queued message" })),
      );
      yield* play.expect(Locator.text("Editing in the composer", { exact: false })).toExist();
      yield* play.click(Locator.attr("data-chat-provider-model-picker", "true"));
      yield* play.type(HtmlLocator.label("Search models"), "haiku");
      yield* play.expect(HtmlLocator.role("option", { name: "Claude Haiku, Claude" })).toExist();
    }).pipe(
      Effect.provide(
        makePlayApp({
          url: `/local/${THREAD}`,
          primary: {
            serverConfig: {
              providers: [
                replay,
                codex,
                provider({
                  instanceId: "claude",
                  displayName: "Claude",
                  models: [
                    {
                      slug: "claude-haiku",
                      name: "Claude Haiku",
                      isCustom: false,
                      capabilities: null,
                    },
                  ],
                }),
              ],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...twoQueued,
                    runs: twoQueued.runs.map((run) =>
                      run.id === "run-1" ? { ...run, status: "running" as const } : run,
                    ),
                  },
                },
              },
            },
          },
        }),
      ),
    ),
);
