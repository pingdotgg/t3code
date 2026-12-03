import {
  DEFAULT_CLIENT_SETTINGS,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { snapshotFromDetail } from "../../domain/thread/timeline.ts";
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
      .loaded("client", { ...DEFAULT_CLIENT_SETTINGS, confirmThreadDelete: false })
      .loaded("thread", snapshot("Side chat", []))
      .emitted(SideChatPaneEvents.ChangedTab({ title: "Side chat", state: null, used: false }))
      .send(SideChatPaneMessage.ReceivedOperateAccess({ granted: false }))
      .send(SideChatPaneMessage.PressedDelete())
      .expectNone();
  }),
);
