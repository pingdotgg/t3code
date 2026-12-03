import { ProviderInstanceId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { snapshotFromDetail } from "../../domain/thread/timeline.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { SideChatPane, SideChatPaneEvents } from "./SideChatPane.ts";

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
