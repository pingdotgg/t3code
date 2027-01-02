import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  GitRefName,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type VcsStatusResult } from "@t3tools/contracts/git";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Story from "effect/ui/testing/Story";

import { memoryStorage } from "../../testkit/fixtures/AppsWebDrafts.ts";
import { savedRightPanels } from "../../testkit/fixtures/RightPanel.ts";
import { snapshotFromDetail } from "../domain/thread/timeline.ts";
import { citationPath } from "../lib/markdown/citations.ts";
import { serverConfig } from "../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { T3ServerRequestError } from "../services/T3Server.ts";
import { Toast } from "../ui/index.ts";
import { ComposerAsk } from "./composer/composerState.ts";
import { SaveDraftPick, writeDraftPick } from "./composer/draftPicks.ts";
import { ThreadAsk } from "./thread/messages.ts";
import { PanelAsk } from "./panel/panelRequest.ts";
import { withProactiveOffer } from "./panel/proactivePanels.ts";
import { panelStoresNow, RightPanelStore } from "./app/appCommands.ts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { RunThreadMenuOp } from "./thread/threadMenu.ts";
import type { ThreadItem } from "../model.ts";
import { AppRoute } from "../routes.ts";
import {
  LoadCitedPage,
  MoveDepartedDraft,
  LoadForkPage,
  RefreshCheckoutStatus,
  RenameThread,
  ResolveRelatedThread,
  RestoreThreadBranch,
  ResumeThread,
  RetryThreadStream,
  ClearFailedHandoff,
  DismissedThreadHandoffs,
  RunHandoffAction,
  RunThreadAction,
  SearchThreadFind,
  SendMessage,
  SetThreadModel,
  ThreadView,
  ThreadViewEvents,
  ThreadViewMessage,
} from "./ThreadView.ts";
import { type FindServer } from "./thread/threadFind.ts";
import { findForMessageMatch } from "./sidebar/messageFind.ts";
import { ForgetFileReveal } from "../lib/fileScroll.ts";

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
  environmentId: LOCAL_ENVIRONMENT_ID,
  cwd: "/workspace/codething-mvp",
  modelOptions: [],
  diffPanelOpen: false,
  terminalOpen: false,
  theme: "dark" as const,
};

describe("ThreadView", () => {
  it.effect("remembers the scroll request the timeline settled after, so a re-show resumes", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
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
        .keepPending("serverOrigin")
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
        environmentId: LOCAL_ENVIRONMENT_ID,
        threadId,
      });
      s.resolve(RetryThreadStream, Component.noop);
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
        .keepPending("serverOrigin")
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
          .keepPending("serverOrigin")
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

  it.effect(
    "git status reads again when the agent may have changed the checkout, as apps/web",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(ThreadView, props);
        const cwd = props.cwd;
        s.loaded("worktreeSetup", null)
          .loaded("childInputs", [])
          .keepPending("config")
          .keepPending("serverOrigin")
          .keepPending("settings")
          .loaded("thread", snapshot([["m-1", "hello"]]))
          // The first revision seen is the one the status was read under.
          .send(ThreadViewMessage.ChangedWorkspaceRevision({ cwd, revision: "turn-1" }))
          .expectNone()
          .send(ThreadViewMessage.ChangedWorkspaceRevision({ cwd, revision: "turn-1" }))
          .expectNone()
          .send(ThreadViewMessage.ChangedWorkspaceRevision({ cwd, revision: "turn-2" }))
          .expectExact(RefreshCheckoutStatus.make({ cwd }))
          .resolve(RefreshCheckoutStatus, Component.noop)
          // Another checkout's first read is not a change.
          .send(
            ThreadViewMessage.ChangedWorkspaceRevision({ cwd: "/worktree", revision: "turn-3" }),
          )
          .expectNone();
      }),
  );

  it.effect("refuses an empty title and leaves an unchanged one", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.PressedStartRename())
        .expectExact(HtmlCommand.Focus, HtmlCommand.Select)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .send(ThreadViewMessage.UpdatedTitleDraft({ value: "  " }))
        .send(ThreadViewMessage.SubmittedRename({}))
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
        .send(ThreadViewMessage.SubmittedRename({}))
        .expectNone();
      assert.isFalse(s.model.isRenamingTitle);

      s.send(ThreadViewMessage.PressedStartRename())
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .send(ThreadViewMessage.UpdatedTitleDraft({ value: "Found things" }))
        .send(ThreadViewMessage.SubmittedRename({}))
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
        .keepPending("serverOrigin")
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
        .keepPending("serverOrigin")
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

  it.effect("asks before unpinning only while the confirm-unpin setting is on, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, confirmThreadUnpin: true })
        .send(ThreadViewMessage.PickedThreadAction({ value: "unpin" }))
        .expectNone();
      assert.strictEqual(s.model.confirmingUnpin?.question.title, 'Unpin thread "Find things"?');

      s.send(ThreadViewMessage.ConfirmedUnpinThread())
        .expectExact(RunThreadAction.make({ threadId: props.threadId, action: "unpin" }))
        .resolve(RunThreadAction, Component.noop);
    }),
  );

  it.effect(
    "a pop-out opens a side chat in the main window and toggles its own panels, as apps/web (#51939)",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(ThreadView, { ...props, inPopout: true });
        const sideChat = ThreadId.make("thread-side-1");
        s.loaded("worktreeSetup", null)
          .keepPending("config")
          .keepPending("serverOrigin")
          .keepPending("settings")
          .loaded("thread", snapshot([["m-1", "hello"]]))
          .loaded("childInputs", [])
          .send(ThreadViewMessage.PressedSideChat({ threadId: sideChat }))
          .emitted(ThreadViewEvents.RequestedOpenThread({ threadId: sideChat }))
          .send(ThreadViewMessage.PressedToggleDiff())
          .emitted(
            ThreadViewEvents.RequestedToggleDiffPanel({
              ask: PanelAsk.ToggleDiff({ show: true }),
            }),
          );
      }),
  );

  it.effect(
    "a chat file link opens in a dialog, or the side panel as set, as apps/web (#63563)",
    () =>
      Effect.gen(function* () {
        const link = ThreadViewMessage.RequestedOpenFileInPanel({
          path: "src/app.ts",
          line: 3,
          link: true,
        });
        const open = (fileLinkOpenTarget: "dialog" | "panel") =>
          Story.make(ThreadView, props).pipe(
            Effect.map((s) =>
              s
                .loaded("worktreeSetup", null)
                .keepPending("config")
                .keepPending("serverOrigin")
                .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, fileLinkOpenTarget })
                .loaded("thread", snapshot([["m-1", "hello"]]))
                .loaded("childInputs", [])
                .send(link),
            ),
          );
        const dialog = yield* open("dialog");
        assert.deepStrictEqual(dialog.model.fileDialog, { path: "src/app.ts", line: 3, reveal: 1 });
        // The link's line is revealed again, even where the file was last read elsewhere.
        dialog.resolve(ForgetFileReveal, Component.noop);
        assert.isNull(dialog.model.panelRequest);
        // "Open in panel" hands the file over to the side panel and closes the dialog.
        dialog.send(ThreadViewMessage.PressedFileDialogOpenInPanel()).emitted(
          ThreadViewEvents.RequestedToggleDiffPanel({
            ask: PanelAsk.OpenFile({ path: "src/app.ts", line: 3 }),
          }),
        );
        assert.isNull(dialog.model.fileDialog);
        // A folder still opens in the panel.
        dialog
          .send(
            ThreadViewMessage.RequestedOpenFileInPanel({
              path: "src",
              line: 1,
              link: true,
              directory: true,
            }),
          )
          .emitted(
            ThreadViewEvents.RequestedToggleDiffPanel({
              ask: PanelAsk.OpenFile({ path: "src", line: 1, directory: true }),
            }),
          );
        assert.isNull(dialog.model.fileDialog);

        const panel = yield* open("panel");
        panel.emitted(
          ThreadViewEvents.RequestedToggleDiffPanel({
            ask: PanelAsk.OpenFile({ path: "src/app.ts", line: 3 }),
          }),
        );
        assert.isNull(panel.model.fileDialog);
      }),
  );

  it.effect("settles through App so the next thread opens, as apps/web's title menu", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("childInputs", [])
        .send(ThreadViewMessage.PickedThreadAction({ value: "settle" }))
        .emitted(ThreadViewEvents.RequestedSettleThread());
    }),
  );

  it.effect("snoozes until the custom time it is given, or opens the snooze options", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("childInputs", [])
        .send(ThreadViewMessage.PickedThreadAction({ value: "snooze:custom" }));
      assert.isTrue(s.model.customSnoozeOpen);

      s.send(ThreadViewMessage.PickedCustomSnooze({ snoozedUntil: "2026-12-04T09:00:00.000Z" }))
        .expectExact(RunThreadMenuOp)
        .emitted(ThreadViewEvents.SnoozedThread())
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
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("childInputs", [])
        .send(ThreadViewMessage.PressedStartRename())
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .send(ThreadViewMessage.UpdatedTitleDraft({ value: "Half typed" }))
        .send(ThreadViewMessage.PressedHeaderButtonWhileRenaming())
        // The field's blur follows the press.
        .send(ThreadViewMessage.SubmittedRename({}))
        .expectNone();
      assert.isFalse(s.model.isRenamingTitle);
    }),
  );

  it.effect("asking for find while it is open searches again from the first turn on screen", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.given((model) => ({ ...model, findOpen: true }))
        .loaded("worktreeSetup", null)
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded(
          "thread",
          snapshot([
            ["m-1", "needle one"],
            ["m-2", "needle two"],
          ]),
        )
        .loaded("config", serverConfig({ threadFind: true }))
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
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded(
          "thread",
          snapshot([
            ["m-1", "needle one"],
            ["m-2", "needle two"],
          ]),
        )
        .loaded("config", serverConfig({ threadFind: true }))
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

  it("a message search match opens find on its accented phrase, whole word or word start, as apps/web (#50949, #51611, #52263)", () => {
    const queryOf = (snippet: string, query: string) =>
      findForMessageMatch({ snippet }, query).query;
    assert.strictEqual(
      queryOf("First deploy the test build. Then deploy Café after approval.", "deploy cafe"),
      "deploy Café",
    );
    assert.strictEqual(queryOf("éresume, then Résumé", "resume"), "Résumé");
    assert.strictEqual(queryOf("Check autoresume before résumés", "resume"), "résumé");
  });

  it.effect(
    "a message search match selects the word it matched, not an earlier one in its message, as apps/web (#52142)",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(ThreadView, props);
        const find = findForMessageMatch(
          { snippet: "…offer décafé, then café with dessert.", messageId: "m-2" },
          "cafe",
        );
        s.loaded("worktreeSetup", null)
          .keepPending("serverOrigin")
          .keepPending("settings")
          .loaded(
            "thread",
            snapshot([
              ["m-1", "café first"],
              ["m-2", "We offer décafé, then café with dessert."],
            ]),
          )
          .loaded("config", serverConfig({ threadFind: true }))
          .loaded("childInputs", [])
          .send(ThreadViewMessage.ReceivedRequest({ seq: 1, ask: ThreadAsk.FindText(find) }))
          .emitted(ThreadViewEvents.HandledRequest({ seq: 1 }))
          .resolve(HtmlCommand.Focus, { found: true })
          .resolve(HtmlCommand.Select, { found: true });
        assert.strictEqual(s.model.findQuery, "café");
        // m-1's café, then m-2's "décafé" and "café": the snippet's hit is the third.
        assert.strictEqual(s.model.findIndex, 2);
      }),
  );

  it.effect(
    "a new running subagent opens the Subagents tab and records the offer, as apps/web (#49751, #52125)",
    () =>
      Effect.gen(function* () {
        const recorded = RightPanelStore.set(
          withProactiveOffer(
            panelStoresNow().rightPanel,
            scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId }),
            "proactiveSubagentsKey",
            "task-1,thread:child-1",
          ),
        );
        const s = yield* Story.make(ThreadView, props);
        s.loaded("worktreeSetup", null)
          .loaded("childInputs", [])
          .keepPending("config")
          .keepPending("serverOrigin")
          .keepPending("settings")
          .loaded("thread", snapshot([["m-1", "hello"]]))
          .send(
            ThreadViewMessage.ObservedProactiveSubagents({
              key: "task-1|thread:child-1",
              activeKey: "task-1|thread:child-1",
            }),
          )
          .emitted(
            ThreadViewEvents.RequestedToggleDiffPanel({
              ask: PanelAsk.OpenSurface({ kind: "subagents", proactive: true }),
              proactive: true,
            }),
          )
          .resolve(recorded, Component.noop);
        assert.deepStrictEqual(
          s.model.panelRequest?.ask,
          PanelAsk.OpenSurface({ kind: "subagents", proactive: true }),
        );
        assert.deepStrictEqual(s.model.proactiveSubagents, {
          active: true,
          deferredRunId: null,
          deferredPullRequests: null,
        });
      }),
  );

  it.effect(
    "a new subagent leaves a panel the user changed since the offer was observed, as apps/web (#49751)",
    () =>
      Effect.gen(function* () {
        const threadKey = scopedThreadKey({
          environmentId: props.environmentId,
          threadId: props.threadId,
        });
        const store = panelStoresNow().rightPanel;
        const s = yield* Story.make(ThreadView, props);
        s.loaded("worktreeSetup", null)
          .loaded("childInputs", [])
          .keepPending("config")
          .keepPending("serverOrigin")
          .keepPending("settings")
          .loaded("thread", snapshot([["m-1", "hello"]]))
          .send(ThreadViewMessage.ObservedProactiveSubagents({ key: null, activeKey: null }))
          // The user opens the panel after the offer was observed.
          .props((current) => ({ ...current, diffPanelOpen: true }))
          .send(ThreadViewMessage.ObservedProactiveSubagents({ key: "task-1", activeKey: null }))
          .resolve(
            RightPanelStore.set(
              withProactiveOffer(store, threadKey, "proactiveSubagentsKey", "task-1"),
            ),
            Component.noop,
          );
        assert.strictEqual(s.model.panelRequest, null);
        // Closed again, the panel is as it was observed, so a new child opens it.
        s.props((current) => ({ ...current, diffPanelOpen: false }))
          .send(
            ThreadViewMessage.ObservedProactiveSubagents({
              key: "task-1,task-2",
              activeKey: "task-2",
            }),
          )
          .emitted(
            ThreadViewEvents.RequestedToggleDiffPanel({
              ask: PanelAsk.OpenSurface({ kind: "subagents", proactive: true }),
              proactive: true,
            }),
          )
          .resolve(
            RightPanelStore.set(
              withProactiveOffer(store, threadKey, "proactiveSubagentsKey", "task-1,task-2"),
            ),
            Component.noop,
          );
        assert.deepStrictEqual(
          s.model.panelRequest?.ask,
          PanelAsk.OpenSurface({ kind: "subagents", proactive: true }),
        );
      }),
  );

  it.effect("a side chat the composer started opens as a right panel tab, as apps/web", () =>
    Effect.gen(function* () {
      const sideChat = ThreadId.make("thread-side-1");
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.StartedSideChat({ threadId: sideChat }))
        .emitted(
          ThreadViewEvents.RequestedToggleDiffPanel({
            ask: PanelAsk.OpenSideChat({ threadId: sideChat }),
          }),
        );
      assert.deepStrictEqual(
        s.model.panelRequest?.ask,
        PanelAsk.OpenSideChat({ threadId: sideChat }),
      );
    }),
  );

  it.effect("a subagent opened from the end of the timeline opens where the setting says", () =>
    Effect.gen(function* () {
      const child = ThreadId.make("thread-child-1");
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .send(ThreadViewMessage.PressedOpenSideThread({ threadId: child }))
        .emitted(
          ThreadViewEvents.RequestedToggleDiffPanel({
            ask: PanelAsk.OpenSideChat({ threadId: child }),
          }),
        );
      assert.deepStrictEqual(s.model.panelRequest?.ask, PanelAsk.OpenSideChat({ threadId: child }));

      const main = yield* Story.make(ThreadView, props);
      main
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, sideThreadOpenTarget: "main" })
        .send(ThreadViewMessage.PressedOpenSideThread({ threadId: child }))
        .emitted(ThreadViewEvents.RequestedOpenThread({ threadId: child }));
      assert.isNull(main.model.panelRequest);
    }),
  );

  it.effect("a thread link opens a subagent or side chat where the setting says, as apps/web", () =>
    Effect.gen(function* () {
      const child = ThreadId.make("thread-child-1");
      const start = (settings: typeof DEFAULT_CLIENT_SETTINGS) =>
        Effect.map(Story.make(ThreadView, props), (s) =>
          s
            .loaded("worktreeSetup", null)
            .keepPending("serverOrigin")
            .loaded("childInputs", [])
            .loaded("config", serverConfig())
            .loaded("thread", snapshot([["m-1", "hello"]]))
            .loaded("settings", settings),
        );
      // A created-thread, read-thread or sender link names only the thread: its shell decides.
      const s = yield* start(DEFAULT_CLIENT_SETTINGS);
      s.send(ThreadViewMessage.PressedOpenThread({ threadId: child })).expectExact(
        ResolveRelatedThread.make({ threadId: child, shellOmitsChildren: false }),
      );
      s.resolve(
        ResolveRelatedThread,
        ThreadViewMessage.ResolvedRelatedThread({ threadId: child, open: "side" }),
      ).emitted(
        ThreadViewEvents.RequestedToggleDiffPanel({
          ask: PanelAsk.OpenSideChat({ threadId: child }),
        }),
      );
      assert.deepStrictEqual(s.model.panelRequest?.ask, PanelAsk.OpenSideChat({ threadId: child }));

      const main = yield* start({ ...DEFAULT_CLIENT_SETTINGS, sideThreadOpenTarget: "main" });
      main
        .send(ThreadViewMessage.ResolvedRelatedThread({ threadId: child, open: "side" }))
        .emitted(ThreadViewEvents.RequestedOpenThread({ threadId: child }));
      assert.isNull(main.model.panelRequest);

      // Any other thread opens in this one's place.
      const other = yield* start(DEFAULT_CLIENT_SETTINGS);
      other
        .send(ThreadViewMessage.ResolvedRelatedThread({ threadId: child, open: "thread" }))
        .emitted(ThreadViewEvents.RequestedOpenThread({ threadId: child }));
      assert.isNull(other.model.panelRequest);
    }),
  );

  it.effect("a newer thread link replaces one still waiting for its thread", () =>
    Effect.gen(function* () {
      const first = ThreadId.make("thread-child-1");
      const second = ThreadId.make("thread-child-2");
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .keepPending("serverOrigin")
        .loaded("childInputs", [])
        .loaded("config", serverConfig())
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .send(ThreadViewMessage.PressedOpenThread({ threadId: first }))
        .send(ThreadViewMessage.PressedOpenThread({ threadId: second }))
        .expectExact(ResolveRelatedThread.make({ threadId: second, shellOmitsChildren: false }))
        .resolve(
          ResolveRelatedThread,
          ThreadViewMessage.ResolvedRelatedThread({ threadId: second, open: "thread" }),
        )
        .emitted(ThreadViewEvents.RequestedOpenThread({ threadId: second }));
    }),
  );

  it.effect(
    "a thread link to a deleted thread says so, and one resolved off screen does nothing",
    () =>
      Effect.gen(function* () {
        const child = ThreadId.make("thread-child-1");
        const s = yield* Story.make(ThreadView, props);
        s.loaded("worktreeSetup", null)
          .loaded("childInputs", [])
          .keepPending("config")
          .keepPending("serverOrigin")
          .loaded("thread", snapshot([["m-1", "hello"]]))
          .loaded("settings", DEFAULT_CLIENT_SETTINGS)
          .send(ThreadViewMessage.ResolvedRelatedThread({ threadId: child, open: "gone" }))
          .sent(
            Toast.Owner,
            Toast.add({
              id: "related-thread-gone",
              variant: "info",
              title: "This thread is no longer available",
            }),
          );

        const hidden = yield* Story.make(ThreadView, { ...props, onScreen: false });
        hidden
          .loaded("thread", snapshot([["m-1", "hello"]]))
          .loaded("settings", DEFAULT_CLIENT_SETTINGS)
          .send(ThreadViewMessage.ResolvedRelatedThread({ threadId: child, open: "side" }))
          .expectNone();
        assert.isNull(hidden.model.panelRequest);
      }),
  );

  it.effect("a subagent row's modifier opens it in the place the setting does not name", () =>
    Effect.gen(function* () {
      const child = ThreadId.make("thread-child-1");
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .send(ThreadViewMessage.PressedOpenSideThread({ threadId: child, intent: "alternate" }))
        .emitted(ThreadViewEvents.RequestedOpenThread({ threadId: child }));
      assert.isNull(s.model.panelRequest);

      const main = yield* Story.make(ThreadView, props);
      main
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, sideThreadOpenTarget: "main" })
        .send(ThreadViewMessage.PressedOpenSideThread({ threadId: child, intent: "alternate" }))
        .emitted(
          ThreadViewEvents.RequestedToggleDiffPanel({
            ask: PanelAsk.OpenSideChat({ threadId: child }),
          }),
        );
      assert.deepStrictEqual(
        main.model.panelRequest?.ask,
        PanelAsk.OpenSideChat({ threadId: child }),
      );
    }),
  );

  it.effect("a remote subagent read through the link opens where the setting and click say", () =>
    Effect.gen(function* () {
      const target = {
        viaEnvironmentId: LOCAL_ENVIRONMENT_ID,
        environmentId: EnvironmentId.make("studio"),
        threadId: ThreadId.make("thread-remote-1"),
        label: "Studio",
        title: "Audit tests",
      };
      const linkedRoute = Router.Push.make({
        route: AppRoute.LinkedThread({
          params: {
            viaEnvironmentId: target.viaEnvironmentId,
            linkedEnvironmentId: target.environmentId,
            linkedThreadId: target.threadId,
          },
        }),
      });
      // The default setting: a plain click opens the tab, the modifier the main view.
      const panel = yield* Story.make(ThreadView, props);
      panel
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .send(ThreadViewMessage.PressedOpenLinkedThread({ target, intent: "primary" }))
        .emitted(
          ThreadViewEvents.RequestedToggleDiffPanel({ ask: PanelAsk.OpenLinkedThread({ target }) }),
        );
      assert.deepStrictEqual(panel.model.panelRequest?.ask, PanelAsk.OpenLinkedThread({ target }));
      panel
        .send(ThreadViewMessage.PressedOpenLinkedThread({ target, intent: "alternate" }))
        .expectExact(linkedRoute)
        .resolve(Router.Push, "navigated");

      // "Open subagents and side chats in: main view": the modifier opens the tab.
      const main = yield* Story.make(ThreadView, props);
      main
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, sideThreadOpenTarget: "main" })
        .send(ThreadViewMessage.PressedOpenLinkedThread({ target, intent: "alternate" }))
        .emitted(
          ThreadViewEvents.RequestedToggleDiffPanel({ ask: PanelAsk.OpenLinkedThread({ target }) }),
        );
      assert.deepStrictEqual(main.model.panelRequest?.ask, PanelAsk.OpenLinkedThread({ target }));
      main
        .send(ThreadViewMessage.PressedOpenLinkedThread({ target, intent: "primary" }))
        .expectExact(linkedRoute)
        .resolve(Router.Push, "navigated");
    }),
  );

  it.effect("deletes without asking while the confirm-delete setting is off", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, confirmThreadDelete: false })
        .send(ThreadViewMessage.PickedThreadAction({ value: "delete" }))
        .emitted(ThreadViewEvents.RequestedDeleteThread());
      assert.isNull(s.model.confirmingDelete);
    }),
  );

  it.effect("a details popover that turns out to fit beside a preview opens inline (#52102)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .keepPending("thread")
        .loaded("worktreeSetup", null)
        .loaded("childInputs", []);
      s.send(ThreadViewMessage.ChangedCanvasFit({ fits: true, tall: true }))
        .send(ThreadViewMessage.ToggledDetailsCard())
        .send(ThreadViewMessage.ChangedCanvasFit({ fits: true, tall: false }))
        .send(ThreadViewMessage.ToggledDetailsCard());
      assert.isFalse(s.model.detailsCardOpen);
      assert.isTrue(s.model.detailsPopoverOpen);
      s.send(ThreadViewMessage.ChangedCanvasFit({ fits: true, tall: true }));
      assert.isFalse(s.model.detailsPopoverOpen);
      assert.isTrue(s.model.detailsCardOpen);
    }),
  );
});

const turn = (status: string, ids: ReadonlyArray<string>) => {
  const built = snapshot(ids.map((id) => [id, `message ${id}`] as const));
  return { ...built, detail: { ...built.detail, status } };
};

// apps/web's scrolling: a thread's first message is held near the top while its reply comes in, and
// "Scroll to end" shows only once the reader moved away, not whenever content runs past the view.
describe("ThreadView floating browser", () => {
  const floating = (panelOpen: boolean) =>
    Effect.map(Story.make(ThreadView, { ...props, diffPanelOpen: panelOpen }), (s) =>
      s
        .given((model) => ({ ...model, floatingPreviewTabId: "tab-1" }))
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .loaded("thread", snapshot([])),
    );

  it.effect(
    "a browser the open panel brings to the front no longer floats, as apps/web (#52434)",
    () =>
      Effect.gen(function* () {
        const s = yield* floating(true);
        s.send(ThreadViewMessage.PanelShowedPreviewTab({ tabId: "tab-2" }));
        assert.strictEqual(s.model.floatingPreviewTabId, "tab-1");
        s.send(ThreadViewMessage.PanelShowedPreviewTab({ tabId: "tab-1" }));
        assert.isNull(s.model.floatingPreviewTabId);
      }),
  );

  it.effect(
    "a browser a side chat in the panel opens floats over the chat that hosts it, as apps/web (#55300)",
    () =>
      Effect.gen(function* () {
        const s = yield* floating(false);
        const sideChat = ThreadId.make("side-chat-1");
        s.send(
          ThreadViewMessage.RevealedPanelThreadPreviewTab({
            threadId: sideChat,
            tabId: "tab-9",
            force: false,
          }),
        );
        assert.strictEqual(s.model.floatingPreviewTabId, "tab-9");
        assert.strictEqual(s.model.floatingPreviewThreadId, sideChat);
        s.send(ThreadViewMessage.ClosedFloatingPreview());
        assert.isNull(s.model.floatingPreviewThreadId);
      }),
  );

  it.effect(
    "a forced reveal of a panel tab opens the panel on that tab, as apps/web (#53149)",
    () =>
      Effect.gen(function* () {
        const { storage } = memoryStorage(
          savedRightPanels({
            [`${LOCAL_ENVIRONMENT_ID}:${threadId}`]: {
              surfaces: [
                { id: "diff", kind: "diff" },
                { id: "browser:tab-1", kind: "preview", resourceId: "tab-1" },
              ],
              activeSurfaceId: "diff",
            },
          }),
        );
        vi.stubGlobal("window", { localStorage: storage });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
        const s = yield* floating(false);
        s.send(ThreadViewMessage.RevealedPreviewTab({ tabId: "tab-1", force: true, known: true }));
        s.emitted(
          ThreadViewEvents.RequestedToggleDiffPanel({
            ask: PanelAsk.ShowPreviewTab({ tabId: "tab-1" }),
          }),
        );
        assert.deepStrictEqual(
          s.model.panelRequest?.ask,
          PanelAsk.ShowPreviewTab({ tabId: "tab-1" }),
        );
        assert.isNull(s.model.floatingPreviewTabId);
      }),
  );
});

describe("ThreadView timeline follow", () => {
  it.effect("opens at the last message the reader sent when they ask to, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, openThreadsAtLastUserMessage: true })
        .loaded("thread", turn("idle", ["m-1", "m-2"]));
      const last = turn("idle", ["m-1", "m-2"]).rows.findLast(
        (row) => row._tag === "UserMessage",
      )?.id;
      assert.strictEqual(s.model.scrollRequest.rowId, last);
      assert.strictEqual(s.model.scrollRequest.align, "start");
      // It is an opening, not a new turn: nothing holds the reply.
      assert.isNull(s.model.anchor);
    }),
  );

  it.effect("opens at the last message even when the settings arrive after the thread", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .keepPending("settings")
        .loaded("thread", turn("idle", ["m-1", "m-2"]));
      // Nothing is decided, or painted, until the settings say where the thread opens.
      assert.isNull(s.model.seenUserRow);
      assert.strictEqual(s.model.scrollRequest.nonce, 0);
      s.loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, openThreadsAtLastUserMessage: true });
      const last = turn("idle", ["m-1", "m-2"]).rows.findLast(
        (row) => row._tag === "UserMessage",
      )?.id;
      assert.strictEqual(s.model.scrollRequest.rowId, last);
      assert.strictEqual(s.model.scrollRequest.align, "start");
    }),
  );

  it.effect("holds a thread's first message near the top until its turn ends", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", []));
      assert.isNull(s.model.anchor);

      const started = turn("running", ["m-1"]);
      s.loaded("thread", started);
      const sent = started.rows.findLast((row) => row._tag === "UserMessage")!.id;
      assert.deepStrictEqual(s.model.anchor, { rowId: sent, sawRunning: true });
      assert.deepStrictEqual(
        { rowId: s.model.scrollRequest.rowId, align: s.model.scrollRequest.align },
        { rowId: sent, align: "start" },
      );

      // Ended, it lets go where the reader is: no scroll to the end.
      const nonce = s.model.scrollRequest.nonce;
      s.loaded("thread", turn("idle", ["m-1"]));
      assert.isNull(s.model.anchor);
      assert.strictEqual(s.model.scrollRequest.nonce, nonce);
    }),
  );

  // apps/web gives the end space only to the first user message among the loaded rows.
  it.effect("keeps a follow-up message at the end, as apps/web (#67245)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", ["m-1"]));
      s.send(ThreadViewMessage.SentComposerPrompt());
      s.loaded("thread", turn("running", ["m-1", "m-2"]));
      assert.isNull(s.model.anchor);
      assert.notStrictEqual(s.model.scrollRequest.align, "start");
    }),
  );

  it.effect(
    "keeps a sent message at the end while earlier history is not loaded, even once it loads, as apps/web (#67245)",
    () =>
      Effect.gen(function* () {
        const withEarlier = (ids: ReadonlyArray<string>, hasEarlier: boolean) => {
          const built = turn("running", ids);
          return { ...built, meta: { ...built.meta, hasEarlier } };
        };
        const s = yield* Story.make(ThreadView, props);
        s.keepPending("config")
          .keepPending("serverOrigin")
          .loaded("settings", DEFAULT_CLIENT_SETTINGS)
          .keepPending("worktreeSetup")
          .keepPending("childInputs")
          .loaded("thread", withEarlier([], true));
        s.send(ThreadViewMessage.SentComposerPrompt());
        // The loaded rows hold no other user message, but the rows not loaded may.
        s.loaded("thread", withEarlier(["m-1"], true));
        assert.isNull(s.model.anchor);
        // Remembered per message: the history loading later does not pin it after all.
        s.loaded("thread", withEarlier(["m-1"], false));
        assert.isNull(s.model.anchor);
        assert.notStrictEqual(s.model.scrollRequest.align, "start");
      }),
  );

  it.effect("leaves a reader who moved away where they are when a turn starts", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", []));
      s.send(ThreadViewMessage.NavigatedTimelineAway());
      s.loaded("thread", turn("running", ["m-1"]));
      assert.isNull(s.model.anchor);
    }),
  );

  it.effect("holds the reader's own sent message even after they moved away", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", []));
      s.send(ThreadViewMessage.NavigatedTimelineAway());
      // The composer sent it itself, as apps/web's anchorNewTurn follows a send.
      s.send(ThreadViewMessage.SentComposerPrompt());
      const started = turn("running", ["m-1"]);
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
        .keepPending("serverOrigin")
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

  it.effect("shows Scroll to end after jumping to an earlier cited response", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", turn("idle", ["m-1", "m-2", "m-3"]));
      const path = citationPath({
        version: 1,
        environmentId: props.environmentId,
        threadId,
        messageId: MessageId.make("m-1"),
        text: "message m-1",
        start: 0,
        end: 11,
        prefix: "",
        suffix: "",
      });
      const [pathname = "", hash = ""] = path.split("#");
      s.send(ThreadViewMessage.ReceivedCitationLocation({ pathname, hash: `#${hash}` }));
      assert.strictEqual(s.model.citationReveal?.state, "revealed");

      s.send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: false }));
      assert.strictEqual(s.model.followRelease, "away");
    }),
  );
});

describe("ThreadView citations", () => {
  it.effect("opens deferred turn folds toward a cited response, as apps/web (#48522)", () =>
    Effect.gen(function* () {
      const folded = (folds: number, ids: ReadonlyArray<string>) => {
        const built = turn("idle", ids);
        return { ...built, meta: { ...built.meta, deferredTurnFolds: folds } };
      };
      const s = yield* Story.make(ThreadView, props);
      s.keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .keepPending("worktreeSetup")
        .keepPending("childInputs")
        .loaded("thread", folded(3, ["m-3"]));
      const path = citationPath({
        version: 1,
        environmentId: props.environmentId,
        threadId,
        messageId: MessageId.make("m-1"),
        text: "message m-1",
        start: 0,
        end: 11,
        prefix: "",
        suffix: "",
      });
      const [pathname = "", hash = ""] = path.split("#");
      s.send(ThreadViewMessage.ReceivedCitationLocation({ pathname, hash: `#${hash}` }));
      const nonce = s.model.citationReveal?.nonce ?? 0;
      const page = LoadCitedPage.make({ threadId, messageId: "m-1", nonce });
      s.expectExact(page);

      // A page that opened a fold but not the response's asks for the next.
      s.loaded("thread", folded(2, ["m-2", "m-3"]));
      s.resolve(LoadCitedPage, ThreadViewMessage.LoadedCitedPage({ nonce, failed: false }));
      s.expectExact(page);
      s.loaded("thread", folded(1, ["m-1", "m-2", "m-3"]));
      assert.strictEqual(s.model.citationReveal?.state, "revealed");
      s.resolve(LoadCitedPage, ThreadViewMessage.LoadedCitedPage({ nonce, failed: false }));
    }),
  );
});

describe("ThreadView citations while syncing", () => {
  it.effect(
    "waits for a thread that is catching up before calling a newer message missing, as apps/web (#69810)",
    () =>
      Effect.gen(function* () {
        const syncing = (catchingUp: boolean, ids: ReadonlyArray<string>) => {
          const built = turn("idle", ids);
          return { ...built, meta: { ...built.meta, catchingUp } };
        };
        const s = yield* Story.make(ThreadView, props);
        s.keepPending("config")
          .keepPending("serverOrigin")
          .keepPending("settings")
          .keepPending("worktreeSetup")
          .keepPending("childInputs")
          .loaded("thread", syncing(true, ["m-1"]));
        const path = citationPath({
          version: 1,
          environmentId: props.environmentId,
          threadId,
          messageId: MessageId.make("m-2"),
          text: "message m-2",
          start: 0,
          end: 11,
          prefix: "",
          suffix: "",
        });
        const [pathname = "", hash = ""] = path.split("#");
        s.send(ThreadViewMessage.ReceivedCitationLocation({ pathname, hash: `#${hash}` }));
        assert.strictEqual(s.model.actionError, null);
        assert.strictEqual(s.model.citationReveal?.state, "pending");

        // The sync answers with the newer message.
        s.loaded("thread", syncing(false, ["m-1", "m-2"]));
        assert.strictEqual(s.model.citationReveal?.state, "revealed");
      }),
  );
});

describe("ThreadView /fork", () => {
  it.effect(
    "loads earlier history until the last reply shows, then forks it, as apps/web (#56335)",
    () =>
      Effect.gen(function* () {
        const withTarget = (forkTarget: ReturnType<typeof turn>["meta"]["forkTarget"]) => {
          const built = turn("idle", ["m-3"]);
          return { ...built, meta: { ...built.meta, forkTarget } };
        };
        const s = yield* Story.make(ThreadView, props);
        s.keepPending("config")
          .keepPending("serverOrigin")
          .keepPending("settings")
          .keepPending("worktreeSetup")
          .keepPending("childInputs")
          .loaded("thread", withTarget({ _tag: "load", cursor: "start:" }));
        const fork = { expected: "/fork ", rangeStart: 0, rangeEnd: 6 };
        s.send(ThreadViewMessage.RequestedForkLatest(fork));
        s.expectExact(LoadForkPage.make({ threadId }));
        assert.strictEqual(s.model.forkRequest?.state, "loading");

        // The page landed with the reply's run, so the composer takes /fork out and forks it.
        s.loaded(
          "thread",
          withTarget({ _tag: "run", sourceThreadId: threadId, runId: RunId.make("run-2") }),
        );
        s.resolve(LoadForkPage, ThreadViewMessage.LoadedForkPage({ failed: false }));
        assert.isNull(s.model.forkRequest);
        assert.deepStrictEqual(
          s.model.composerRequest?.ask,
          ComposerAsk.ConsumeFork({
            ...fork,
            sourceThreadId: threadId,
            runId: RunId.make("run-2"),
          }),
        );
      }),
  );
});

const onBranch = (branch: string) => {
  const built = snapshot([["m-1", "hello"]]);
  return { ...built, detail: { ...built.detail, branch } };
};

const checkout = (refName: string, dirty: boolean): VcsStatusResult => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: GitRefName.make(refName),
  hasWorkingTreeChanges: dirty,
  workingTree: { files: [], insertions: dirty ? 1 : 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
});

const writeAccess = { sourceControlWrite: true, orchestrationOperate: true };

// apps/web's branch-change notice: the project folder is checked out on another branch than the
// thread's, and Restore branch switches it back.
describe("ThreadView branch change", () => {
  it.effect("Restore branch checks out the thread's branch, then focuses the composer", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", onBranch("feature"))
        .loaded("checkout", checkout("main", false))
        .loaded("gitAccess", writeAccess)
        .send(ThreadViewMessage.PressedRestoreBranch())
        .expectExact(RestoreThreadBranch.make({ threadId, cwd: props.cwd, branch: "feature" }))
        .resolve(RestoreThreadBranch, ThreadViewMessage.SucceededRestoreBranch());
      assert.deepStrictEqual(s.model.composerRequest?.ask, ComposerAsk.Focus());
    }),
  );

  it.effect("asks before switching a checkout with uncommitted changes", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", onBranch("feature"))
        .loaded("checkout", checkout("main", true))
        .loaded("gitAccess", writeAccess)
        .send(ThreadViewMessage.PressedRestoreBranch())
        .expectNone();
      assert.strictEqual(s.model.confirmingBranchRestore?.question.title, "Switch to feature?");

      s.send(ThreadViewMessage.ConfirmedRestoreBranch())
        .expectExact(RestoreThreadBranch.make({ threadId, cwd: props.cwd, branch: "feature" }))
        .resolve(
          RestoreThreadBranch,
          ThreadViewMessage.FailedRestoreBranch({ stage: "checkout", description: "conflict" }),
        )
        .sent(
          Toast.Owner,
          Toast.add({
            id: "branch-restore",
            variant: "error",
            title: "Failed to switch checkout",
            description: "conflict",
          }),
        );
    }),
  );

  it.effect("the goal line's command goes through the composer, with the end in view", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", onBranch("feature"))
        .loaded("checkout", checkout("main", false))
        .loaded("gitAccess", writeAccess)
        .send(ThreadViewMessage.ScrolledTimeline({ firstRowId: "m-1", atEnd: false }));
      const before = s.model.scrollRequest.nonce;
      s.send(
        ThreadViewMessage.RequestedThreadCommand({
          text: "/goal resume",
          failureMessage: "Failed to resume goal.",
        }),
      ).expectNone();
      assert.deepStrictEqual(
        s.model.composerRequest?.ask,
        ComposerAsk.SendCommand({ text: "/goal resume", failureMessage: "Failed to resume goal." }),
      );
      // apps/web scrolls to the end as the command goes.
      assert.strictEqual(s.model.scrollRequest.nonce, before + 1);
      assert.isNull(s.model.scrollRequest.rowId);
      assert.strictEqual(s.model.followRelease, "following");
    }),
  );

  it.effect("a session without write access cannot restore the branch", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", onBranch("feature"))
        .loaded("checkout", checkout("main", false))
        .loaded("gitAccess", { ...writeAccess, sourceControlWrite: false })
        .send(ThreadViewMessage.PressedRestoreBranch())
        .expectNone();
    }),
  );
});

const thread = (overrides: Partial<ThreadItem>): ThreadItem => ({
  id: threadId,
  environmentId: LOCAL_ENVIRONMENT_ID,
  projectId: ProjectId.make("proj-1"),
  title: "Find things",
  status: "idle",
  provider: ProviderInstanceId.make("devReplay"),
  model: "showcase",
  interactionMode: "default",
  runtimeMode: "full-access",
  branch: null,
  updatedAt: "2026-11-01T12:00:00.000Z",
  latestMessagePreview: null,
  hasPendingApproval: false,
  lastError: null,
  ...overrides,
});

describe("ThreadView handoff", () => {
  it.effect("Keep it here and Make it a normal thread run the thread's handoff commands", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.PressedHandoffAction({ action: "cancel" }))
        .expectExact(RunHandoffAction.make({ threadId, action: "cancel" }))
        .resolve(
          RunHandoffAction,
          ThreadViewMessage.FailedHandoffAction({ action: "cancel", description: "Too late" }),
        )
        .sent(
          Toast.Owner,
          Toast.add({
            id: "thread-handoff:cancel",
            variant: "error",
            title: "Could not cancel the move",
            description: "Too late",
          }),
        );
    }),
  );

  it.effect("dismissing a failed move clears it on the environment for every client (#51141)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.shared(DismissedThreadHandoffs, [])
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.DismissedHandoff({ handoffId: "handoff-1" }))
        .expectExact(
          DismissedThreadHandoffs.set(["handoff-1"]),
          ClearFailedHandoff.make({ threadId, handoffId: "handoff-1" }),
        )
        .resolve(ClearFailedHandoff, Component.noop)
        .resolve(DismissedThreadHandoffs.set(["handoff-1"]), Component.noop);
    }),
  );

  it.effect("Try again on a failed move opens the handoff dialog", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, props);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .send(ThreadViewMessage.PressedHandoffAction({ action: "retry" }))
        .emitted(ThreadViewEvents.RequestedThreadHandoff());
    }),
  );

  it.effect("Open on the machine goes to the moved thread through this one's link", () =>
    Effect.gen(function* () {
      const there = EnvironmentId.make("env-there");
      const moved = ThreadId.make("thread-there");
      const s = yield* Story.make(ThreadView, {
        ...props,
        fallbackThread: thread({
          handoff: {
            state: "departed",
            handoffId: "handoff-1",
            environmentId: there,
            label: "Studio",
            threadId: moved,
          },
        }),
      });
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .keepPending("handoffDestination")
        .send(ThreadViewMessage.PressedHandoffAction({ action: "open" }))
        .expectExact(
          Router.Push.make({
            route: AppRoute.LinkedThread({
              params: {
                viaEnvironmentId: LOCAL_ENVIRONMENT_ID,
                linkedEnvironmentId: there,
                linkedThreadId: moved,
              },
            }),
          }),
        )
        .resolve(Router.Push, "navigated");
    }),
  );
});

describe("ThreadView handoff follower", () => {
  const there = EnvironmentId.make("env-there");
  const moved = ThreadId.make("thread-there");
  const departed = {
    ...props,
    fallbackThread: thread({
      handoff: {
        state: "departed",
        handoffId: "handoff-1",
        environmentId: there,
        label: "Studio",
        threadId: moved,
      },
    }),
  };
  it.effect("a moved thread follows itself, and its unsent message, to where it continues", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, departed);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("handoffDestination", false)
        .expectExact(
          MoveDepartedDraft.make({
            from: threadKey({ environmentId: LOCAL_ENVIRONMENT_ID, threadId }),
            to: threadKey({ environmentId: there, threadId: moved }),
          }),
          Router.Replace.make({
            route: AppRoute.LinkedThread({
              params: {
                viaEnvironmentId: LOCAL_ENVIRONMENT_ID,
                linkedEnvironmentId: there,
                linkedThreadId: moved,
              },
            }),
          }),
        )
        .resolve(MoveDepartedDraft, Component.noop)
        .resolve(Router.Replace, "navigated");
    }),
  );

  it.effect("stays when the machine it moved to is turned off (#54732)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadView, departed);
      s.loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("config")
        .keepPending("serverOrigin")
        .keepPending("settings")
        .loaded("thread", snapshot([["m-1", "hello"]]))
        .loaded("handoffDestination", true)
        .expectNone();
    }),
  );
});

/** A server that labels skills itself reads the thread's provider's. */
const serverFind: FindServer = {
  progressive: true,
  theme: "dark",
  noneSelectedLabel: "None selected",
  providerInstanceId: ProviderInstanceId.make("devReplay"),
  skills: null,
};

describe("ThreadView progressive find", () => {
  it.effect("shows the first match while the server counts, and steps once it is done", () =>
    Effect.gen(function* () {
      const loaded = snapshot([["m-1", "a needle"]]);
      const s = yield* Story.make(ThreadView, props);
      s.given((model) => ({ ...model, findOpen: true }))
        .loaded("worktreeSetup", null)
        .loaded("childInputs", [])
        .keepPending("settings")
        .keepPending("serverOrigin")
        .loaded(
          "config",
          serverConfig({
            threadFindProgressive: true,
            threadFindServerSkills: true,
          }),
        )
        .loaded("thread", { ...loaded, meta: { ...loaded.meta, hasEarlier: true } })
        .send(ThreadViewMessage.UpdatedFindQuery({ value: "needle" }))
        .expectExact(
          SearchThreadFind.make({
            threadId,
            query: "needle",
            start: { entryId: "m-1", occurrence: 0 },
            offset: 0,
            debounce: true,
            ...serverFind,
          }),
        );

      const first = { entryId: "m-1", runId: null, occurrence: 0, index: 0 };
      s.send(
        ThreadViewMessage.ReceivedFindResult({
          query: "needle",
          total: 1,
          match: first,
          complete: false,
        }),
      );
      assert.isTrue(s.model.findServer?.counting);
      // Steps wait for the count: only the first search is still out.
      s.send(ThreadViewMessage.PressedFindNext()).expectExact(SearchThreadFind);

      s.send(
        ThreadViewMessage.ReceivedFindResult({
          query: "needle",
          total: 3,
          match: first,
          complete: true,
        }),
      );
      assert.isFalse(s.model.findServer?.counting);
      assert.strictEqual(s.model.findAnnouncement, "1/3");
      // The step replaces the search that was counting.
      s.send(ThreadViewMessage.PressedFindNext()).expectExact(
        SearchThreadFind.make({
          threadId,
          query: "needle",
          start: { entryId: "m-1", occurrence: 0 },
          offset: 1,
          debounce: false,
          ...serverFind,
        }),
      );
      s.resolve(SearchThreadFind, ThreadViewMessage.FailedFindSearch({ query: "stale" }));
    }),
  );

  describe("the draft holds the composer's picks until a message carries them, as apps/web", () => {
    const key = `${LOCAL_ENVIRONMENT_ID}\u0000${threadId}`;
    const loaded = () =>
      Effect.map(Story.make(ThreadView, props), (s) =>
        s
          .loaded("worktreeSetup", null)
          .loaded("childInputs", [])
          .keepPending("config")
          .keepPending("serverOrigin")
          .keepPending("settings")
          .loaded("thread", snapshot([["m-1", "hello"]])),
      );

    it.effect("a model of another provider instance waits for the next message", () =>
      Effect.gen(function* () {
        const s = yield* loaded();
        const choice = { provider: ProviderInstanceId.make("codex"), model: "gpt-5" };
        // The traits it starts with are kept with it, as apps/web's draft keeps them.
        const pick = { ...choice, options: [{ id: "reasoningEffort", value: "low" }] };
        s.send(ThreadViewMessage.SelectedComposerModel(pick)).expectExact(
          SaveDraftPick.make({ key, model: pick }),
        );
        assert.deepStrictEqual(s.model.heldModel, pick);
        s.resolve(SaveDraftPick, Component.noop);

        // A message the composer hands over goes on the held model.
        s.send(ThreadViewMessage.SubmittedComposerPrompt({ text: "go" })).expectExact(
          SendMessage.make({ threadId, text: "go", ...choice }),
        );
        s.resolve(SendMessage, Component.noop);
      }),
    );

    it.effect("a reloaded thread starts on the held pick with the traits picked for it", () =>
      Effect.gen(function* () {
        const pick = {
          provider: ProviderInstanceId.make("codex"),
          model: "gpt-5",
          options: [{ id: "reasoningEffort", value: "low" }],
        };
        const { storage } = memoryStorage();
        vi.stubGlobal("window", { localStorage: storage });
        writeDraftPick(key, { model: pick });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
        const s = yield* loaded();
        assert.deepStrictEqual(s.model.heldModel, pick);
      }),
    );

    it.effect("a seeded pick applies only while the thread has not started, as apps/web", () =>
      Effect.gen(function* () {
        const seeded = { provider: ProviderInstanceId.make("codex"), model: "gpt-5", seeded: true };
        const { storage } = memoryStorage();
        vi.stubGlobal("window", { localStorage: storage });
        writeDraftPick(key, { model: seeded });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
        const sentTo = (rows: ReadonlyArray<readonly [string, string]>, runtimeStatus?: string) =>
          Effect.map(Story.make(ThreadView, props), (s) => {
            const loaded = snapshot(rows);
            s.loaded("worktreeSetup", null)
              .loaded("childInputs", [])
              .keepPending("config")
              .keepPending("serverOrigin")
              .keepPending("settings")
              .loaded(
                "thread",
                runtimeStatus === undefined
                  ? loaded
                  : { ...loaded, meta: { ...loaded.meta, runtimeStatus } },
              )
              .send(ThreadViewMessage.SubmittedComposerPrompt({ text: "go" }));
            const args = s.pending.find((pending) => pending.command.name === "t3/SendMessage")
              ?.command.args;
            s.resolve(SendMessage, Component.noop);
            return args;
          });
        assert.deepInclude(yield* sentTo([]), { provider: "codex", model: "gpt-5" });
        assert.deepInclude(yield* sentTo([["m-1", "hello"]]), {
          provider: "devReplay",
          model: "showcase",
        });
        // A live session counts as started even before it holds any items.
        assert.deepInclude(yield* sentTo([], "ready"), {
          provider: "devReplay",
          model: "showcase",
        });
      }),
    );

    it.effect("the thread's own instance takes the pick now, and the draft lets go of it", () =>
      Effect.gen(function* () {
        const s = yield* loaded();
        const pick = { provider: ProviderInstanceId.make("devReplay"), model: "other" };
        s.send(ThreadViewMessage.SelectedComposerModel(pick)).expectExact(
          SaveDraftPick.make({ key, model: pick }),
          SetThreadModel.make({ threadId, ...pick }),
        );
        s.resolve(SaveDraftPick, Component.noop)
          .resolve(SetThreadModel, ThreadViewMessage.AppliedComposerModel(pick))
          .expectExact(SaveDraftPick.make({ key, model: null }));
        assert.isNull(s.model.heldModel);
        s.resolve(SaveDraftPick, Component.noop);

        // A refused pick stays in the draft, for the next message to carry.
        s.send(ThreadViewMessage.SelectedComposerModel(pick))
          .resolve(SaveDraftPick, Component.noop)
          .resolve(SetThreadModel, ThreadViewMessage.FailedComposerModel({ message: "offline" }))
          .sent(
            Toast.Owner,
            Toast.add({
              id: "thread-model-pick",
              variant: "error",
              title: "Could not apply model selection",
              description: "This model pick was not saved. offline",
            }),
          );
        assert.deepStrictEqual(s.model.heldModel, pick);
      }),
    );

    it.effect("an interaction mode stays in the draft instead of changing the thread", () =>
      Effect.gen(function* () {
        const s = yield* loaded();
        s.send(
          ThreadViewMessage.SelectedComposerInteractionMode({ interactionMode: "plan" }),
        ).expectExact(SaveDraftPick.make({ key, interactionMode: "plan" }));
        s.resolve(SaveDraftPick, Component.noop);
      }),
    );
  });
});
