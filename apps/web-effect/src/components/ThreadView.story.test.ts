import { ProviderInstanceId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import { snapshotFromDetail } from "../domain/thread/timeline.ts";
import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { T3ServerRequestError } from "../services/T3Server.ts";
import { LoadEarlier, RetryThreadStream, ThreadView, ThreadViewMessage } from "./ThreadView.ts";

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
});
