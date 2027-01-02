import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Story from "effect/ui/testing/Story";

import { snapshotFromDetail } from "../../domain/thread/timeline.ts";
import { serverConfig } from "../../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID, SHELL_STATE } from "../../../testkit/fixtures/ViewModels.ts";
import { Toast } from "../../ui/index.ts";
import { ComposerAsk } from "../composer/composerState.ts";
import {
  LinkResolution,
  LookupCommitLink,
  ResolveChangeRequestLink,
} from "../panel/openChangeRequest.ts";
import { PanelAsk } from "../panel/panelRequest.ts";
import { FindChatFileLink } from "../thread/FindChatFileLink.ts";
import { entryIdOf } from "../thread/threadFind.ts";
import {
  DeleteSideChat,
  LoadEarlier,
  SearchSideChatFind,
  SideChatPane,
  SideChatPaneEvents,
  SideChatPaneMessage,
  StopPaneSubagent,
} from "./SideChatPane.ts";
import { type FindServer } from "../thread/threadFind.ts";

const threadId = ThreadId.make("side-1");

const snapshot = (title: string, messages: ReadonlyArray<string>) =>
  snapshotFromDetail({
    threadId,
    title,
    status: "idle",
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    items: messages.map((text, index) => ({
      _tag: "UserMessage" as const,
      id: TurnItemId.make(`m-${index}`),
      text,
      createdAt: "2026-11-01T12:00:00.000Z",
    })),
  });

const props = {
  threadId,
  environmentId: LOCAL_ENVIRONMENT_ID,
  cwd: "/workspace/codething-mvp",
  theme: "dark" as const,
};

/** An older server is told the thread's provider's skill labels. */
const olderServerFind: FindServer = {
  progressive: false,
  theme: "dark",
  noneSelectedLabel: "None selected",
  providerInstanceId: ProviderInstanceId.make("devReplay"),
  skills: [],
};

it.effect("tells its tab what changed in the side chat, once per change", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("client")
      .keepPending("shells")
      .loaded("thread", snapshot("Side chat", []))
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: false,
          readOnly: false,
        }),
      )
      // A new snapshot that changes nothing the tab shows is not reported again.
      .loaded("thread", snapshot("Side chat", []))
      .expectNone()
      .loaded("thread", snapshot("Why is it slow?", ["Why is it slow?"]))
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Why is it slow?",
          state: null,
          used: true,
          readOnly: false,
        }),
      );
  }),
);

it.effect(
  "marks its tab running while background work outlasts the turn, as apps/web (#70623)",
  () =>
    Effect.gen(function* () {
      const row = { ...SHELL_STATE.threads[0]!, id: threadId, title: "Side chat" };
      const shells = (status: string) => ({
        ...SHELL_STATE,
        unlistedThreads: [{ ...row, status }],
      });
      const s = yield* Story.make(SideChatPane, props);
      s.keepPending("config")
        .keepPending("client")
        .loaded("shells", shells("idle"))
        .loaded("thread", snapshot("Side chat", []))
        .emitted(
          SideChatPaneEvents.ChangedTab({
            title: "Side chat",
            state: null,
            used: false,
            readOnly: false,
          }),
        )
        // The turn ended, but a command it started still runs: the list's row waits on it.
        .loaded("shells", shells("waiting"))
        .emitted(
          SideChatPaneEvents.ChangedTab({
            title: "Side chat",
            state: "running",
            used: false,
            readOnly: false,
          }),
        );
    }),
);

it.effect("loads a queued message into its composer to edit, as the main thread does", () =>
  Effect.gen(function* () {
    const runId = RunId.make("run-queued");
    const base = snapshot("Why is it slow?", ["Why is it slow?"]);
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("client")
      .keepPending("shells")
      .loaded("thread", {
        ...base,
        meta: {
          ...base.meta,
          queued: [
            {
              runId,
              text: "And memory?",
              attachmentCount: 0,
              attribution: null,
              sender: "",
              images: [],
              files: [],
              editable: true,
              send: "steer",
              targetRunId: null,
              targetAttemptId: null,
            },
          ],
        },
      })
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Why is it slow?",
          state: null,
          used: true,
          readOnly: false,
        }),
      )
      .send(SideChatPaneMessage.PressedEditQueued({ runId, text: "And memory?" }));
    assert.strictEqual(s.model.editingQueuedRunId, runId);
    assert.deepStrictEqual(
      s.model.composerRequest?.ask,
      ComposerAsk.Replace({ id: runId, text: "And memory?" }),
    );
  }),
);

it.effect("says a failed delete in a toast", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("shells")
      .loaded("client", { ...DEFAULT_CLIENT_SETTINGS, confirmThreadDelete: false })
      .loaded("thread", snapshot("Side chat", []))
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: false,
          readOnly: false,
        }),
      )
      .send(SideChatPaneMessage.PressedDelete())
      .expectExact(DeleteSideChat)
      .resolve(DeleteSideChat, SideChatPaneMessage.FailedDelete({ message: "Not allowed" }))
      .sent(
        Toast.Owner,
        Toast.add({
          id: `side-chat-delete:${threadId}`,
          variant: "error",
          title: "Could not delete the side chat",
          description: "Not allowed",
        }),
      );
  }),
);

it.effect(
  "a subagent's header goes back to the Subagents tab, opens it in the main view and stops it, as apps/web SideThreadPane (#49751)",
  () =>
    Effect.gen(function* () {
      const stop = { kind: "subagent" as const, threadId, subagentId: null };
      const s = yield* Story.make(SideChatPane, { ...props, subagentsTab: true });
      s.keepPending("config")
        .keepPending("shells")
        .keepPending("client")
        .loaded("thread", snapshot("Explorer", []))
        .emitted(
          SideChatPaneEvents.ChangedTab({
            title: "Explorer",
            state: null,
            used: false,
            readOnly: false,
          }),
        )
        .send(
          SideChatPaneMessage.ReceivedSubagentPane({
            pane: {
              status: "running",
              timing: { status: "running", startedAt: null, completedAt: null },
              stop,
              driver: null,
            },
          }),
        )
        .send(SideChatPaneMessage.PressedBackToSubagents())
        .emitted(SideChatPaneEvents.RequestedBackToSubagents())
        .send(SideChatPaneMessage.PressedOpenInMainView())
        .emitted(SideChatPaneEvents.RequestedOpenInMainView())
        .send(SideChatPaneMessage.PressedStopSubagent())
        .expectExact(StopPaneSubagent)
        .resolve(StopPaneSubagent, SideChatPaneMessage.SettledStopSubagent({ failed: "subagent" }))
        .sent(
          Toast.Owner,
          Toast.add({
            id: `subagent-stop:${threadId}`,
            variant: "error",
            title: "Could not stop subagent",
          }),
        );
    }),
);

it.effect("deletes nothing once the host says this session may not change threads", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("shells")
      .loaded("client", { ...DEFAULT_CLIENT_SETTINGS, confirmThreadDelete: false })
      .loaded("thread", snapshot("Side chat", []))
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: false,
          readOnly: false,
        }),
      )
      .send(SideChatPaneMessage.ReceivedOperateAccess({ granted: false }))
      .send(SideChatPaneMessage.PressedDelete())
      .expectNone();
  }),
);

it.effect("counts as listed only once the thread list names it, so a new fork is not deleted", () =>
  Effect.gen(function* () {
    const shell = (ids: ReadonlyArray<ThreadId>) => ({
      projects: [],
      threads: ids.map((id) => ({
        id,
        environmentId: LOCAL_ENVIRONMENT_ID,
        projectId: ProjectId.make("project-1"),
        title: "Side chat",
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
      })),
    });
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("client")
      .loaded("thread", snapshot("Side chat", []))
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: false,
          readOnly: false,
        }),
      )
      // Just forked: the list has not caught up yet.
      .loaded("shells", shell([]));
    assert.isFalse(s.model.listed);
    s.loaded("shells", shell([threadId]));
    assert.isTrue(s.model.listed);
    // Leaving the list now reads as a delete; the flag stays to say so.
    s.loaded("shells", shell([]));
    assert.isTrue(s.model.listed);
  }),
);

it.effect("finds in the side chat's own turns and reveals each match it steps to", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("client")
      .keepPending("shells")
      .loaded("config", serverConfig({ threadFind: true }))
      .loaded("thread", snapshot("Side chat", ["a needle", "no match", "another needle"]))
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: true,
          readOnly: false,
        }),
      )
      .send(SideChatPaneMessage.PressedFindShortcut())
      .expectExact(HtmlCommand.Focus, HtmlCommand.Select)
      .resolve(HtmlCommand.Focus, { found: true })
      .resolve(HtmlCommand.Select, { found: true })
      .send(SideChatPaneMessage.UpdatedFindQuery({ value: "needle" }));
    const rowOf = (index: number) =>
      s.queries.thread._tag === "Success" ? s.queries.thread.value.rows[index]?.id : undefined;
    assert.strictEqual(s.model.findAnnouncement, "1/2");
    assert.strictEqual(s.model.scrollRequest.rowId, rowOf(0));

    s.send(SideChatPaneMessage.PressedFindNext());
    assert.strictEqual(s.model.findAnnouncement, "2/2");
    assert.strictEqual(s.model.scrollRequest.rowId, rowOf(2));

    s.send(SideChatPaneMessage.ClosedFind());
    assert.isFalse(s.model.findOpen);
    assert.strictEqual(s.model.findQuery, "");
  }),
);

it.effect("finds in the side chat's unloaded history through the server, loading its match", () =>
  Effect.gen(function* () {
    const loaded = snapshot("Side chat", ["old needle", "a needle"]);
    const [oldRow, newRow] = loaded.rows;
    if (oldRow === undefined || newRow === undefined) return assert.fail("rows");
    const recent = {
      ...loaded,
      rows: [newRow],
      meta: { ...loaded.meta, hasEarlier: true },
    };
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("client")
      .keepPending("shells")
      .loaded("config", serverConfig({ threadFind: true }))
      .loaded("thread", recent)
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: true,
          readOnly: false,
        }),
      )
      .send(SideChatPaneMessage.PressedFindShortcut())
      .resolve(HtmlCommand.Focus, { found: true })
      .resolve(HtmlCommand.Select, { found: true })
      .send(SideChatPaneMessage.UpdatedFindQuery({ value: "needle" }))
      .expectExact(
        SearchSideChatFind.make({
          threadId,
          query: "needle",
          start: { entryId: entryIdOf(newRow), occurrence: 0 },
          offset: 0,
          debounce: true,
          ...olderServerFind,
        }),
      );
    assert.strictEqual(s.model.findAnnouncement, "Searching…");

    s.resolve(
      SearchSideChatFind,
      SideChatPaneMessage.ReceivedFindResult({
        query: "needle",
        total: 2,
        match: { entryId: entryIdOf(newRow), runId: null, occurrence: 0, index: 1 },
        complete: true,
      }),
    );
    assert.strictEqual(s.model.findAnnouncement, "2/2");

    // The previous match is in history not loaded: the server finds it and its turns load.
    s.send(SideChatPaneMessage.PressedFindPrevious()).expectExact(
      SearchSideChatFind.make({
        threadId,
        query: "needle",
        start: { entryId: entryIdOf(newRow), occurrence: 0 },
        offset: -1,
        debounce: false,
        ...olderServerFind,
      }),
    );
    s.resolve(
      SearchSideChatFind,
      SideChatPaneMessage.ReceivedFindResult({
        query: "needle",
        total: 2,
        match: { entryId: entryIdOf(oldRow), runId: null, occurrence: 0, index: 0 },
        complete: true,
      }),
    ).expectExact(LoadEarlier.make({ threadId, throughEntryId: entryIdOf(oldRow), runId: null }));
    assert.strictEqual(s.model.findAnnouncement, "1/2");

    s.resolve(LoadEarlier, Component.noop).loaded("thread", loaded);
    assert.strictEqual(s.model.scrollRequest.rowId, oldRow.id);
    assert.isNull(s.model.findRevealEntryId);
  }),
);

it.effect("leaves the find shortcut to the browser where the server does not search threads", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("client")
      .keepPending("shells")
      .loaded("config", serverConfig())
      .loaded("thread", snapshot("Side chat", ["a needle"]))
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: true,
          readOnly: false,
        }),
      )
      .send(SideChatPaneMessage.PressedFindShortcut())
      .expectNone();
    assert.isFalse(s.model.findOpen);
  }),
);

it.effect("opens a commit link pressed in the side chat in its parent's Diff tab", () =>
  Effect.gen(function* () {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const url = `https://github.com/acme/api/commit/${sha}`;
    const token = `${threadId}:1`;
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("client")
      .keepPending("shells")
      .loaded("thread", snapshot("Side chat", []))
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: false,
          readOnly: false,
        }),
      )
      .send(SideChatPaneMessage.PressedChangeRequestLink({ url }))
      .expectExact(
        ResolveChangeRequestLink.make({
          url,
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId,
          pullRequestsInApp: true,
          issuesSupported: false,
        }),
      )
      .resolve(
        ResolveChangeRequestLink,
        LinkResolution.Commit({ sha, url, cwd: "/workspace/parent", fallback: null }),
      )
      // The parent's panel notes what it shows before the lookup runs.
      .emitted(SideChatPaneEvents.RequestedPanelAsk({ ask: PanelAsk.MarkLinkOpen({ token }) }))
      .expectExact(LookupCommitLink.make({ cwd: "/workspace/parent", sha }))
      .resolve(LookupCommitLink, true)
      .emitted(SideChatPaneEvents.RequestedPanelAsk({ ask: PanelAsk.RevealCommit({ sha, token }) }))
      // A lookup a newer link open replaced does nothing.
      .send(SideChatPaneMessage.PressedChangeRequestLink({ url }))
      .resolve(
        ResolveChangeRequestLink,
        LinkResolution.Commit({ sha, url, cwd: "/workspace/parent", fallback: null }),
      )
      .emitted(
        SideChatPaneEvents.RequestedPanelAsk({
          ask: PanelAsk.MarkLinkOpen({ token: `${threadId}:2` }),
        }),
      )
      .resolve(LookupCommitLink, null)
      .expectNone();
  }),
);

it.effect("opens a side chat's own file under its folder over its parent thread, as apps/web", () =>
  Effect.gen(function* () {
    const own = snapshot("Side chat", []);
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("client")
      .keepPending("shells")
      .loaded("thread", { ...own, meta: { ...own.meta, worktreePath: "/scratch/side" } })
      .emitted(
        SideChatPaneEvents.ChangedTab({
          title: "Side chat",
          state: null,
          used: false,
          readOnly: false,
        }),
      )
      .send(
        SideChatPaneMessage.PressedFileLink({ path: "example.txt", line: 10, directory: false }),
      )
      .emitted(
        SideChatPaneEvents.RequestedFileLink({ path: "/scratch/side/example.txt", line: 10 }),
      );
  }),
);

it.effect(
  "looks up a side chat's partial file link before its parent thread opens it, as apps/web",
  () =>
    Effect.gen(function* () {
      const own = snapshot("Side chat", []);
      const s = yield* Story.make(SideChatPane, props);
      s.keepPending("config")
        .keepPending("client")
        .keepPending("shells")
        .loaded("thread", { ...own, meta: { ...own.meta, worktreePath: "/scratch/side" } })
        .emitted(
          SideChatPaneEvents.ChangedTab({
            title: "Side chat",
            state: null,
            used: false,
            readOnly: false,
          }),
        )
        .send(
          SideChatPaneMessage.PressedFileLink({
            path: "user.ts",
            line: 3,
            directory: false,
            lookup: { path: "user.ts", rowId: "row-1" },
          }),
        )
        .expectExact(
          FindChatFileLink.make({
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId,
            cwd: "/scratch/side",
            lookupPath: "user.ts",
            agentDirectories: [],
            gitDirectories: [],
            families: false,
          }),
        )
        .resolve(FindChatFileLink, "/scratch/side/src/models/user.ts")
        .emitted(
          SideChatPaneEvents.RequestedFileLink({
            path: "/scratch/side/src/models/user.ts",
            line: 3,
          }),
        );
    }),
);
