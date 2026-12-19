import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

const threadId = ThreadId.make("thread-cache");
const instanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const threadAt = (snapshotSequence: number): OrchestrationV2ThreadDetailSnapshot => ({
  snapshotSequence,
  projection: {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: `Sequence ${snapshotSequence}`,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: now,
  },
});

describe("IndexedDB thread cache", () => {
  it.effect("an older-only save keeps another tab's newer copy and its clear", () =>
    Effect.gen(function* () {
      // Two stores over one database stand for two tabs of the same origin.
      const tab = Effect.map(Layer.build(ConnectionStorage.layer), (context) =>
        Context.get(context, Persistence.EnvironmentCacheStore),
      );
      const [a, b] = [yield* tab, yield* tab];
      const environmentId = EnvironmentId.make("thread-cache-tabs");
      const savedSequence = a
        .loadThread(environmentId, threadId)
        .pipe(Effect.map(Option.map((saved) => saved.snapshotSequence)));
      const olderOnly = { replaceOlderOnly: true } as const;

      yield* b.saveThread(environmentId, threadAt(12));
      yield* a.saveThread(environmentId, threadAt(11), olderOnly);
      expect(yield* savedSequence).toEqual(Option.some(12));

      yield* a.saveThread(environmentId, threadAt(13), olderOnly);
      expect(yield* savedSequence).toEqual(Option.some(13));

      yield* b.clear(environmentId);
      yield* a.saveThread(environmentId, threadAt(14), olderOnly);
      expect(yield* savedSequence).toEqual(Option.none());
    }),
  );
});
