import { GitCommandError, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Component, Router } from "effect/ui";

import { AppRoute } from "../routes.ts";
import { makePlayApp } from "../../testkit/PlayApp.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import { ResolveRelatedThread, RestoreThreadBranch, ThreadViewMessage } from "./ThreadView.ts";

const threadId = ThreadId.make("thread-1");

layer(
  RestoreThreadBranch.layer.pipe(
    Layer.provideMerge(
      makePlayApp({
        primary: {
          answers: {
            [WS_METHODS.vcsSwitchRef]: ({ cwd }) =>
              Effect.fail(
                new GitCommandError({
                  operation: "switchRef",
                  command: "git switch feature",
                  cwd,
                  detail: "local changes",
                }),
              ),
          },
        },
      }),
    ),
  ),
)("RestoreThreadBranch", (it) => {
  it.effect("reports a refused checkout in the server's words, as apps/web's toast", () =>
    Effect.gen(function* () {
      const result = yield* RestoreThreadBranch.make({
        threadId,
        cwd: "/repo",
        branch: "feature",
      }).effect;
      assert.deepStrictEqual(
        result,
        ThreadViewMessage.FailedRestoreBranch({
          stage: "checkout",
          description: "Git command failed in switchRef (/repo): local changes",
        }),
      );
    }),
  );
});

/** ResolveRelatedThread where the shell read takes `meanwhile`, as a wait for a new thread does. */
const resolveRelated = (meanwhile: (router: Router.Router) => Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const router = yield* Router.Router;
    // The page's ThreadApi, whose related-thread read waits on `meanwhile`.
    const api = Layer.effect(
      ThreadApi.ThreadApi,
      Effect.map(Effect.service(ThreadApi.ThreadApi), (current) =>
        ThreadApi.ThreadApi.of({
          ...current,
          relatedThreadOpen: () => meanwhile(router).pipe(Effect.as("side" as const)),
        }),
      ),
    );
    return yield* ResolveRelatedThread.make({ threadId, shellOmitsChildren: false }).effect.pipe(
      Effect.provide(Layer.fresh(ResolveRelatedThread.layer).pipe(Layer.provide(api))),
    );
  }).pipe(Effect.provide(makePlayApp()));

describe("ResolveRelatedThread", () => {
  it.effect("opens nothing once the page changed while it waited, as apps/web", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* resolveRelated(() => Effect.void),
        ThreadViewMessage.ResolvedRelatedThread({ threadId, open: "side" }),
      );
      assert.deepStrictEqual(
        yield* resolveRelated((router) =>
          router.push(AppRoute.SettingsSection({ params: { section: "connections" } })),
        ),
        Component.noop,
      );
    }),
  );
});
