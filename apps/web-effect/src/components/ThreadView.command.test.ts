import { GitCommandError } from "@t3tools/contracts/git";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as TestHost from "effect/ui/testing/TestHost";

import { AppRoute } from "../routes.ts";
import { thread } from "../../testkit/FakeServer.ts";
import { makePlayApp, PlayServers } from "../../testkit/PlayApp.ts";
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

const sideChatId = ThreadId.make("side-1");

/**
 * ResolveRelatedThread for a side chat the shell does not list yet: `meanwhile` runs while the
 * read waits for its row, which the server then adds, as a new side chat's arrives.
 */
const resolveRelated = (meanwhile: (router: Router.Router) => Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const router = yield* Router.Router;
    const server = (yield* PlayServers).primary;
    // The page's shell is live first, so the read waits for the row rather than giving up.
    yield* TestHost.settle;
    const resolving = yield* ResolveRelatedThread.make({
      threadId: sideChatId,
      shellOmitsChildren: false,
    }).effect.pipe(Effect.provide(Layer.fresh(ResolveRelatedThread.layer)), Effect.forkChild);
    yield* TestHost.settle;
    yield* meanwhile(router);
    server.shell.setRow(
      thread({
        id: sideChatId,
        projectId: "proj-1",
        lineage: {
          rootThreadId: threadId,
          parentThreadId: threadId,
          relationshipToParent: "fork",
          sideChat: true,
        },
      }),
    );
    return yield* Fiber.join(resolving);
  }).pipe(Effect.provide(makePlayApp()));

describe("ResolveRelatedThread", () => {
  it.effect("opens nothing once the page changed while it waited, as apps/web", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* resolveRelated(() => Effect.void),
        ThreadViewMessage.ResolvedRelatedThread({ threadId: sideChatId, open: "side" }),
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
