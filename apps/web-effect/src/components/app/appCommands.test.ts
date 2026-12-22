import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Component, Router } from "effect/ui";
import { Toaster } from "../../ui/Toaster.ts";

import { AppRoute } from "../../routes.ts";
import * as EnvironmentServicesFixtures from "../../services/EnvironmentServices.test-fixtures.ts";
import * as EnvironmentsFixtures from "../../services/Environments.test-fixtures.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import * as SidebarApiFixtures from "../../services/SidebarApi.test-fixtures.ts";
import * as T3ServerFixtures from "../../services/T3Server.test-fixtures.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import type { Question } from "../../ui/ConfirmDialog.ts";
import { CheckAuth, ConfirmUnpinThread, DeleteThread } from "./appCommands.ts";
import { AppMessage } from "./appSchema.ts";

const checkAuthAt = (url: string, pairedFromUrl: boolean) => {
  const history = Router.memoryHistory(url);
  return {
    history,
    layer: CheckAuth.layer.pipe(
      Layer.provideMerge(Router.memory({ routes: AppRoute, history })),
      Layer.provide(T3ServerFixtures.makeMemory({ pairedFromUrl })),
    ),
  };
};

it.effect("a pairing token in the URL leaves it through the Router, and /pair opens home", () =>
  Effect.gen(function* () {
    const { history, layer } = checkAuthAt("/pair?token=secret", true);
    const message = yield* CheckAuth.make({}).effect.pipe(Effect.provide(layer));
    assert.deepStrictEqual(message, AppMessage.CheckedAuth({ authenticated: true, reason: "" }));
    assert.strictEqual(history.current().url, "/");
  }),
);

it.effect("pairing from a page's URL keeps the page and its own search", () =>
  Effect.gen(function* () {
    const { history, layer } = checkAuthAt("/new?project=p1&token=secret", true);
    yield* CheckAuth.make({}).effect.pipe(Effect.provide(layer));
    assert.strictEqual(history.current().url, "/new?project=p1");
  }),
);

it.effect("an existing session leaves the URL alone", () =>
  Effect.gen(function* () {
    const { history, layer } = checkAuthAt("/pair?token=secret", false);
    yield* CheckAuth.make({}).effect.pipe(Effect.provide(layer));
    assert.strictEqual(history.current().url, "/pair?token=secret");
  }),
);

const deleteWithWorktree = (
  removedByServer: boolean,
  threadIds: ReadonlyArray<string> = ["t1"],
  joinedWhileAsking = false,
) => {
  const asked: Array<Question> = [];
  const removed: Array<{ cwd: string; path: string }> = [];
  const calls: Array<string> = [];
  const sidebar = Layer.effect(
    SidebarApi.SidebarApi,
    Effect.map(Effect.service(SidebarApi.SidebarApi), (memory) =>
      SidebarApi.SidebarApi.of({
        ...memory,
        // Every thread in the batch shares the worktree.
        orphanedWorktree: (threadId, deleted = []) =>
          Effect.sync(() => {
            calls.push(`check:${threadId}`);
            return threadIds.every((id) => id === threadId || deleted.includes(ThreadId.make(id)))
              ? {
                  path: "/repo/.t3/wt-1/",
                  projectCwd: "/repo",
                  removedByServer,
                  removedThreadIds: [],
                }
              : null;
          }),
        worktreeStillOrphaned: () => Effect.succeed(!joinedWhileAsking),
        stopSessionBeforeDelete: (threadId) =>
          Effect.sync(() => void calls.push(`stop:${threadId}`)),
        removeWorktree: (input) => Effect.sync(() => void removed.push(input)),
      }),
    ),
  ).pipe(Layer.provide(SidebarApiFixtures.layerMemory));
  const confirmations = Layer.succeed(
    Confirmations,
    Confirmations.of({
      ask: (question) => Effect.sync(() => (asked.push(question), true)),
      answer: () => Effect.void,
      events: Stream.empty,
    }),
  );
  const layer = DeleteThread.layer.pipe(
    Layer.provide(EnvironmentServicesFixtures.makeMemory()),
    Layer.provide(
      Layer.mergeAll(
        sidebar,
        confirmations,
        Toaster.layer,
        T3ServerFixtures.makeMemory(),
        EnvironmentsFixtures.makeMemory([]),
      ),
    ),
  );
  const run = DeleteThread.make({
    threads: threadIds.map((id) => ({
      environmentId: T3ServerFixtures.memoryEnvironmentId,
      threadId: ThreadId.make(id),
    })),
    locale: "en",
  }).effect.pipe(Effect.provide(layer));
  return { asked, removed, calls, run };
};

it.effect("deleting a thread offers its unshared worktree by folder name and removes it", () =>
  Effect.gen(function* () {
    const { asked, removed, run } = deleteWithWorktree(false);
    yield* run;
    assert.deepStrictEqual(
      asked.map((question) => [question.title, question.description]),
      [["Delete the worktree too?", "This thread is the only one linked to this worktree:\nwt-1"]],
    );
    assert.deepStrictEqual(removed, [{ cwd: "/repo", path: "/repo/.t3/wt-1/" }]);
  }),
);

it.effect("a worktree the server cleans up on delete is neither offered nor removed here", () =>
  Effect.gen(function* () {
    const { asked, removed, run } = deleteWithWorktree(true);
    yield* run;
    assert.deepStrictEqual([asked, removed], [[], []]);
  }),
);

it.effect("a batch that shares a worktree asks once, after its other threads are gone", () =>
  Effect.gen(function* () {
    const { asked, removed, calls, run } = deleteWithWorktree(false, ["t1", "t2"]);
    yield* run;
    assert.deepStrictEqual(calls, ["check:t1", "stop:t1", "check:t2", "stop:t2"]);
    assert.strictEqual(asked.length, 1);
    assert.deepStrictEqual(removed, [{ cwd: "/repo", path: "/repo/.t3/wt-1/" }]);
  }),
);

it.effect("deleting a thread keeps a worktree another thread started using meanwhile", () =>
  Effect.gen(function* () {
    const { asked, removed, run } = deleteWithWorktree(false, ["t1"], true);
    yield* run;
    assert.strictEqual(asked.length, 1);
    assert.deepStrictEqual(removed, []);
  }),
);

it.effect("the palette's unpin asks first and unpins only on confirm, as apps/web", () =>
  Effect.gen(function* () {
    const thread = {
      environmentId: T3ServerFixtures.memoryEnvironmentId,
      threadId: ThreadId.make("t1"),
    };
    const answering = (answer: boolean) => {
      const asked: Array<Question> = [];
      const run = ConfirmUnpinThread.make({ thread, title: "Plan", locale: "en" }).effect.pipe(
        Effect.provide(
          ConfirmUnpinThread.layer.pipe(
            Layer.provide(
              Layer.succeed(
                Confirmations,
                Confirmations.of({
                  ask: (question) => Effect.sync(() => (asked.push(question), answer)),
                  answer: () => Effect.void,
                  events: Stream.empty,
                }),
              ),
            ),
          ),
        ),
      );
      return Effect.map(run, (message) => ({ asked, message }));
    };
    const confirmed = yield* answering(true);
    assert.deepStrictEqual(
      confirmed.asked.map((question) => [question.title, question.confirmLabel]),
      [['Unpin thread "Plan"?', "Unpin"]],
    );
    assert.deepStrictEqual(
      confirmed.message,
      AppMessage.RequestedTogglePinThread({ thread, pinned: false }),
    );
    assert.deepStrictEqual((yield* answering(false)).message, Component.noop);
  }),
);
