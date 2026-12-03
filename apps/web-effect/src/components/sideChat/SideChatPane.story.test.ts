import {
  DEFAULT_CLIENT_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";

import { snapshotFromDetail } from "../../domain/thread/timeline.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { Toast } from "../../ui/index.ts";
import { ComposerAsk } from "../composer/composerState.ts";
import {
  DeleteSideChat,
  SideChatPane,
  SideChatPaneEvents,
  SideChatPaneMessage,
} from "./SideChatPane.ts";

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
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  theme: "dark" as const,
};

it.effect("tells its tab what changed in the side chat, once per change", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("client")
      .keepPending("shells")
      .loaded("thread", snapshot("Side chat", []))
      .emitted(SideChatPaneEvents.ChangedTab({ title: "Side chat", state: null, used: false }))
      // A new snapshot that changes nothing the tab shows is not reported again.
      .loaded("thread", snapshot("Side chat", []))
      .expectNone()
      .loaded("thread", snapshot("Why is it slow?", ["Why is it slow?"]))
      .emitted(
        SideChatPaneEvents.ChangedTab({ title: "Why is it slow?", state: null, used: true }),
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
            },
          ],
        },
      })
      .emitted(SideChatPaneEvents.ChangedTab({ title: "Why is it slow?", state: null, used: true }))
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
      .emitted(SideChatPaneEvents.ChangedTab({ title: "Side chat", state: null, used: false }))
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

it.effect("deletes nothing once the host says this session may not change threads", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("config")
      .keepPending("shells")
      .loaded("client", { ...DEFAULT_CLIENT_SETTINGS, confirmThreadDelete: false })
      .loaded("thread", snapshot("Side chat", []))
      .emitted(SideChatPaneEvents.ChangedTab({ title: "Side chat", state: null, used: false }))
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
        environmentId: memoryEnvironmentId,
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
      .emitted(SideChatPaneEvents.ChangedTab({ title: "Side chat", state: null, used: false }))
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
      .loaded("config", ServerConfigFixtures.serverConfig({ threadFind: true }))
      .loaded("thread", snapshot("Side chat", ["a needle", "no match", "another needle"]))
      .emitted(SideChatPaneEvents.ChangedTab({ title: "Side chat", state: null, used: true }))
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

it.effect("leaves the find shortcut to the browser where the server does not search threads", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(SideChatPane, props);
    s.keepPending("client")
      .keepPending("shells")
      .loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("thread", snapshot("Side chat", ["a needle"]))
      .emitted(SideChatPaneEvents.ChangedTab({ title: "Side chat", state: null, used: true }))
      .send(SideChatPaneMessage.PressedFindShortcut())
      .expectNone();
    assert.isFalse(s.model.findOpen);
  }),
);
