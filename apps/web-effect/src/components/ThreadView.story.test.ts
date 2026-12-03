import {
  DEFAULT_CLIENT_SETTINGS,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";

import { snapshotFromDetail } from "../domain/thread/timeline.ts";
import * as ServerConfigFixtures from "../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { T3ServerRequestError } from "../services/T3Server.ts";
import { Toast } from "../ui/index.ts";
import { ComposerAsk } from "./composer/composerState.ts";
import { ThreadAsk } from "./thread/messages.ts";
import { RunThreadMenuOp } from "./thread/threadMenu.ts";
import {
  LoadEarlier,
  RenameThread,
  ResumeThread,
  RetryThreadStream,
  RunThreadAction,
  ThreadView,
  ThreadViewEvents,
  ThreadViewMessage,
} from "./ThreadView.ts";

const threadId = ThreadId.make("thread-1");

const snapshot = (texts: ReadonlyArray<readonly [string, string]>) =>
  snapshotFromDetail({
    threadId,
    title: "Find things",
    status: "idle",
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    items: texts.map(([id, text]) => ({
      _tag: "UserMessage" as const,
      id: TurnItemId.make(id),
      text,
      createdAt: "2026-11-01T12:00:00.000Z",
    })),
  });

const props = {
  threadId,
  projectTitle: "codething-mvp",
  projectIcon: null,
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  modelOptions: [],
  diffPanelOpen: false,
  terminalOpen: false,
  theme: "dark" as const,
};

describe("ThreadView", () => {
  it.effect("reveals the server's find match once its turns land in the snapshot", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.given((model) => ({ ...model, findOpen: true }))
        .keepPending("config")
        .keepPending("settings")
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("thread", snapshot([["m-new", "nothing here"]]))
        .send(ThreadViewMessage.UpdatedFindQuery({ value: "needle" }));
      const before = s.model.scrollRequest.nonce;

      s.send(
        ThreadViewMessage.ReceivedFindResult({
          query: "needle",
          total: 1,
          match: { entryId: "m-old", occurrence: 0, index: 0 },
        }),
      ).expectExact(LoadEarlier);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        threadId,
        throughEntryId: "m-old",
      });
      assert.strictEqual(s.model.findRevealEntryId, "m-old");

      // A push without the match changes nothing; the one that loads its turns reveals it.
      s.loaded("thread", snapshot([["m-new", "still nothing"]]));
      assert.strictEqual(s.model.scrollRequest.nonce, before);
      s.loaded(
        "thread",
        snapshot([
          ["m-old", "the needle"],
          ["m-new", "still nothing"],
        ]),
      );
      assert.isNull(s.model.findRevealEntryId);
      assert.strictEqual(s.model.scrollRequest.rowId, "m-old");
      assert.strictEqual(s.model.scrollRequest.nonce, before + 1);
      s.resolve(LoadEarlier, ThreadViewMessage.PressedScrollToBottom());
    }),
  );

  it.effect("remembers the scroll request the timeline settled after, so a re-show resumes", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("settings")
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: false }));
      assert.strictEqual(s.model.settledNonce, s.model.scrollRequest.nonce);

      // A new request is replayed until the timeline reports scrolling after it.
      s.send(ThreadViewMessage.PressedScrollToBottom());
      assert.notStrictEqual(s.model.settledNonce, s.model.scrollRequest.nonce);
      s.send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: true }));
      assert.strictEqual(s.model.settledNonce, s.model.scrollRequest.nonce);
    }),
  );

  it.effect("keeps the last snapshot when its stream fails, and retries on request", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("settings")
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loadFailed(
          "thread",
          new T3ServerRequestError({ operation: "threadStream", cause: "Connection lost" }),
        );
      const result = s.queries.thread;
      assert.strictEqual(result._tag, "Failure");
      assert.isTrue(result._tag === "Failure" && result.previousSuccess._tag === "Some");

      s.send(ThreadViewMessage.PressedRetryStream()).expectExact(RetryThreadStream);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        environmentId: memoryEnvironmentId,
        threadId,
      });
      s.resolve(RetryThreadStream, Component.noop);
    }),
  );
  it.effect("offers find only on servers that search threads, with its text selected", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("config", ServerConfigFixtures.serverConfig())
        .send(ThreadViewMessage.ReceivedRequest({ seq: 1, ask: ThreadAsk.Find() }))
        .emitted(ThreadViewEvents.HandledRequest({ seq: 1 }))
        .expectNone();
      assert.isFalse(s.model.findOpen);

      s.loaded("config", ServerConfigFixtures.serverConfig({ threadFind: true }))
        .send(ThreadViewMessage.ReceivedRequest({ seq: 2, ask: ThreadAsk.Find() }))
        .emitted(ThreadViewEvents.HandledRequest({ seq: 2 }))
        .expectExact(HtmlCommand.Focus, HtmlCommand.Select)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true });
      assert.isTrue(s.model.findOpen);
    }),
  );

  it.effect("Resume continues the interrupted run, only while the thread can resume", () =>
    Effect.gen(function* () {
      const runId = RunId.make("run-1");
      const stopped = snapshot([["m-1", "hello"]]);
      const resumable = {
        ...stopped,
        meta: { ...stopped.meta, resumableRunId: runId, canResume: true, queueHeld: true },
      };
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("settings")
        .keepPending("config")
        .loaded("thread", resumable)
        .send(ThreadViewMessage.RequestedResumeComposer())
        .expectExact(
          ResumeThread.make({ threadId, runId, queueHeld: true, runtimeMode: "full-access" }),
        )
        .resolve(ResumeThread, Component.noop);

      // A pending request blocks the continuation, which canResume already says.
      s.loaded("thread", { ...resumable, meta: { ...resumable.meta, canResume: false } })
        .send(ThreadViewMessage.RequestedResumeComposer())
        .expectNone();
    }),
  );

  it.effect(
    "the linked prompt toast's Replace draft places the waiting prompt over the draft",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(ThreadView, props);
        s.loaded("worktreeSetup", null)
          .loaded("childInputs", [])
          .keepPending("settings")
          .keepPending("config")
          .loaded("thread", snapshot([["m-1", "hello"]]))
          .send(
            ThreadViewMessage.ReceivedRequest({
              seq: 1,
              ask: ThreadAsk.PlacePrompt({ text: "Review the diff", hiddenCharacters: 2 }),
            }),
          )
          .emitted(ThreadViewEvents.HandledRequest({ seq: 1 }));
        assert.deepStrictEqual(
          s.model.composerRequest?.ask,
          ComposerAsk.PlacePrompt({ text: "Review the diff", hiddenCharacters: 2 }),
        );

        s.send(
          ThreadViewMessage.ReceivedRequest({
            seq: 2,
            ask: ThreadAsk.ReplaceDraftWithLinkedPrompt(),
          }),
        ).emitted(ThreadViewEvents.HandledRequest({ seq: 2 }));
        assert.deepStrictEqual(
          s.model.composerRequest?.ask,
          ComposerAsk.PlacePrompt({ text: "Review the diff", hiddenCharacters: 0, replace: true }),
        );
      }),
  );

  it.effect("Escape closes find into the composer; the close button leaves focus be", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .given((model) => ({ ...model, findOpen: true, findQuery: "hello" }))
        .keepPending("config")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.ToggledFind());
      assert.isFalse(s.model.findOpen);
      assert.deepStrictEqual(s.model.composerRequest?.ask, ComposerAsk.Focus());

      const closed = yield* Story.make(ThreadView, props);
      closed
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .given((model) => ({ ...model, findOpen: true, findQuery: "hello" }))
        .keepPending("config")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.PressedCloseFind());
      assert.isFalse(closed.model.findOpen);
      assert.isNull(closed.model.composerRequest);
    }),
  );

  it.effect("announces each search's outcome once, not every count a stream changes", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .given((model) => ({ ...model, findOpen: true }))
        .keepPending("config")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "a needle"]]))
        .send(ThreadViewMessage.UpdatedFindQuery({ value: "needle" }));
      assert.strictEqual(s.model.findAnnouncement, "1/1");

      s.loaded(
        "thread",
        snapshot([
          ["m-1", "a needle"],
          ["m-2", "another needle"],
        ]),
      );
      assert.strictEqual(s.model.findAnnouncement, "1/1");
      s.send(ThreadViewMessage.PressedFindNext());
      assert.strictEqual(s.model.findAnnouncement, "2/2");
    }),
  );

  it.effect("refuses an empty title and leaves an unchanged one", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.PressedStartRename())
        .expectExact(HtmlCommand.Focus, HtmlCommand.Select)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .send(ThreadViewMessage.UpdatedTitleDraft({ value: "  " }))
        .send(ThreadViewMessage.SubmittedRename())
        .sent(
          Toast.Owner,
          Toast.add({
            id: "thread-rename",
            variant: "warning",
            title: "Thread title cannot be empty",
          }),
        )
        .expectNone();

      s.send(ThreadViewMessage.PressedStartRename())
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .send(ThreadViewMessage.SubmittedRename())
        .expectNone();
      assert.isFalse(s.model.isRenamingTitle);

      s.send(ThreadViewMessage.PressedStartRename())
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .send(ThreadViewMessage.UpdatedTitleDraft({ value: "Found things" }))
        .send(ThreadViewMessage.SubmittedRename())
        .expectExact(RenameThread)
        .resolve(RenameThread, Component.noop);
    }),
  );

  it.effect("cannot rename once the host says this session may not change threads", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.ReceivedOperateAccess({ granted: false }))
        .send(ThreadViewMessage.PressedStartRename())
        .expectNone();
      assert.isFalse(s.model.isRenamingTitle);
    }),
  );

  it.effect("asks before archiving only while the confirm-archive setting is on", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .keepPending("config")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, confirmThreadArchive: true })
        .send(ThreadViewMessage.PickedThreadAction({ value: "archive" }))
        .expectNone();
      assert.strictEqual(
        s.model.confirmingArchive?.question.title,
        'Archive thread "Find things"?',
      );

      s.send(ThreadViewMessage.ConfirmedArchiveThread())
        .expectExact(RunThreadAction)
        .resolve(RunThreadAction, Component.noop);
    }),
  );

  it.effect("snoozes until the custom time it is given, or opens the snooze options", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .keepPending("config")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("childInputs", [])
        .send(ThreadViewMessage.PickedThreadAction({ value: "snooze:custom" }));
      assert.isTrue(s.model.customSnoozeOpen);

      s.send(ThreadViewMessage.PickedCustomSnooze({ snoozedUntil: "2026-12-04T09:00:00.000Z" }))
        .expectExact(RunThreadMenuOp)
        .resolve(RunThreadMenuOp, Component.noop);
      assert.isFalse(s.model.customSnoozeOpen);

      s.send(ThreadViewMessage.PickedThreadAction({ value: "snooze:custom" }))
        .send(ThreadViewMessage.PressedSnoozeOptions())
        .emitted(
          ThreadViewEvents.RequestedOpenSettingsSection({
            section: "threads",
            targetId: "snooze-options",
          }),
        );
      assert.isFalse(s.model.customSnoozeOpen);
    }),
  );

  it.effect("a press on another header button drops the rename instead of saving it", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .keepPending("config")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("childInputs", [])
        .send(ThreadViewMessage.PressedStartRename())
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .send(ThreadViewMessage.UpdatedTitleDraft({ value: "Half typed" }))
        .send(ThreadViewMessage.PressedHeaderButtonWhileRenaming())
        // The field's blur follows the press.
        .send(ThreadViewMessage.SubmittedRename())
        .expectNone();
      assert.isFalse(s.model.isRenamingTitle);
    }),
  );

  it.effect("asking for find while it is open searches again from the first turn on screen", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.given((model) => ({ ...model, findOpen: true }))
        .loaded("worktreeSetup", null)
        .keepPending("settings")
        .loaded(
          "thread",
          snapshot([
            ["m-1", "needle one"],
            ["m-2", "needle two"],
          ]),
        )
        .loaded("config", ServerConfigFixtures.serverConfig({ threadFind: true }))
        .loaded("childInputs", [])
        .send(ThreadViewMessage.UpdatedFindQuery({ value: "needle" }));
      assert.strictEqual(s.model.findIndex, 0);

      s.send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-2", atEnd: false }))
        .send(ThreadViewMessage.ReceivedRequest({ seq: 1, ask: ThreadAsk.Find() }))
        .emitted(ThreadViewEvents.HandledRequest({ seq: 1 }))
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true });
      assert.strictEqual(s.model.findIndex, 1);
    }),
  );

  it.effect("a message search match opens find on its text, from its message", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .keepPending("settings")
        .loaded(
          "thread",
          snapshot([
            ["m-1", "needle one"],
            ["m-2", "needle two"],
          ]),
        )
        .loaded("config", ServerConfigFixtures.serverConfig({ threadFind: true }))
        .loaded("childInputs", [])
        .send(
          ThreadViewMessage.ReceivedRequest({
            seq: 1,
            ask: ThreadAsk.FindText({ query: "needle", entryId: "m-2" }),
          }),
        )
        .emitted(ThreadViewEvents.HandledRequest({ seq: 1 }))
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true });
      assert.isTrue(s.model.findOpen);
      assert.strictEqual(s.model.findQuery, "needle");
      assert.strictEqual(s.model.findIndex, 1);
    }),
  );

  it.effect("deletes without asking while the confirm-delete setting is off", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .keepPending("config")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, confirmThreadDelete: false })
        .send(ThreadViewMessage.PickedThreadAction({ value: "delete" }))
        .emitted(ThreadViewEvents.RequestedDeleteThread());
      assert.isNull(s.model.confirmingDelete);
    }),
  );

  it.effect("the details toggle opens a popover once the canvas is too narrow for the card", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("settings")
        .keepPending("thread")
        .loaded("worktreeSetup", null)
        .loaded("childInputs", []);
      s.send(ThreadViewMessage.ChangedCanvasFit({ fits: false, tall: true })).send(
        ThreadViewMessage.ToggledDetailsCard(),
      );
      // The inline card's choice is kept for when the canvas widens again.
      assert.isTrue(s.model.detailsCardOpen);
      assert.isTrue(s.model.detailsPopoverOpen);
      s.send(ThreadViewMessage.DismissedDetailsPopover());
      assert.isFalse(s.model.detailsPopoverOpen);
      s.send(ThreadViewMessage.ToggledDetailsCard()).send(
        ThreadViewMessage.ChangedCanvasFit({ fits: true, tall: true }),
      );
      assert.isFalse(s.model.detailsPopoverOpen);
      assert.isTrue(s.model.detailsCardOpen);
      // A floating preview leaving the card under 160px also turns it into a popover.
      s.send(ThreadViewMessage.ChangedCanvasFit({ fits: true, tall: false })).send(
        ThreadViewMessage.ToggledDetailsCard(),
      );
      assert.isTrue(s.model.detailsPopoverOpen);
      assert.isTrue(s.model.detailsCardOpen);
    }),
  );
});

const turn = (status: string, ids: ReadonlyArray<string>) => {
  const built = snapshot(ids.map((id) => [id, `message ${id}`] as const));
  return { ...built, detail: { ...built.detail, status } };
};

// apps/web's scrolling: a turn's message is held near the top while its reply comes in, and
// "Scroll to end" shows only once the reader moved away, not whenever content runs past the view.
describe("ThreadView timeline follow", () => {
  it.effect("holds a new turn's message near the top until the turn ends", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("settings")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", ["m-1"]));
      assert.isNull(s.model.anchor);

      const started = turn("running", ["m-1", "m-2"]);
      s.loaded("thread", started);
      const sent = started.rows.findLast((row) => row._tag === "UserMessage")!.id;
      assert.deepStrictEqual(s.model.anchor, { rowId: sent, sawRunning: true });
      assert.deepStrictEqual(
        { rowId: s.model.scrollRequest.rowId, align: s.model.scrollRequest.align },
        { rowId: sent, align: "start" },
      );

      // Ended, it lets go where the reader is: no scroll to the end.
      const nonce = s.model.scrollRequest.nonce;
      s.loaded("thread", turn("idle", ["m-1", "m-2"]));
      assert.isNull(s.model.anchor);
      assert.strictEqual(s.model.scrollRequest.nonce, nonce);
    }),
  );

  it.effect("leaves a reader who moved away where they are when a turn starts", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("settings")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", ["m-1"]));
      s.send(ThreadViewMessage.NavigatedTimelineAway());
      s.loaded("thread", turn("running", ["m-1", "m-2"]));
      assert.isNull(s.model.anchor);
    }),
  );

  it.effect("holds the reader's own sent message even after they moved away", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("settings")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", ["m-1"]));
      s.send(ThreadViewMessage.NavigatedTimelineAway());
      // The composer sent it itself, as apps/web's anchorNewTurn follows a send.
      s.send(ThreadViewMessage.SentComposerPrompt());
      const started = turn("running", ["m-1", "m-2"]);
      s.loaded("thread", started);
      assert.strictEqual(
        s.model.anchor?.rowId,
        started.rows.findLast((row) => row._tag === "UserMessage")!.id,
      );
    }),
  );

  it.effect("shows Scroll to end only once the reader moved away from the end", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("settings")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", ["m-1"]));

      // Content running past the view is not the reader moving away.
      s.send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: false }));
      assert.strictEqual(s.model.followRelease, "following");

      s.send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: true }))
        .send(ThreadViewMessage.NavigatedTimelineAway())
        // The list's report from before the gesture's scroll can't re-arm following.
        .send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: true }));
      assert.strictEqual(s.model.followRelease, "navigated");
      s.send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: false }));
      assert.strictEqual(s.model.followRelease, "away");

      // Back at the end, it follows again.
      s.send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: true }));
      assert.strictEqual(s.model.followRelease, "following");
    }),
  );
});
