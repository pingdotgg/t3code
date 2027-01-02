import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { AppNoDeps } from "../src/components/App.ts";
import { DraftPendingKeys } from "../src/components/composer/pendingKeys.ts";
import { AppRoute } from "../src/routes.ts";
import {
  codex,
  CODEX_ENCODED,
  project,
  provider,
  pullRequest,
  thread,
} from "../testkit/FakeServer.ts";
import { makePlayApp, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const widgets = {
  canonicalKey: "github.com/acme/widgets",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/widgets.git",
  },
  displayName: "acme/widgets",
};

/** A link opened on a server whose project is a checkout of acme/widgets. */
const linkApp = (url: string, options: { readonly archived?: boolean } = {}) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: {
        shell: {
          projects: [
            project({
              id: "proj-1",
              repositoryIdentity: widgets,
              ...(options.archived === true ? { archivedAt: "2026-01-01T00:00:00.000Z" } : {}),
            }),
          ],
        },
      },
    }),
    TestGlobalEvents.layer,
  );

it.effect("a prompt link opens a draft in the repository's project with the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Prompt added from a link", { exact: false })).toExist();
    assert.match((yield* Router.Router).location().url, /^\/draft\//);
    yield* play.expect(Locator.text("Fix the flaky test", { exact: false })).toExist();
  }).pipe(Effect.provide(linkApp("/new?prompt=Fix%20the%20flaky%20test&repo=acme/widgets"))),
);

it.effect(
  "a link to a repository this client lacks offers a clone, naming another host's, and an unreadable link says why",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(Locator.text("You don't have acme/gadgets", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Clone acme/gadgets" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Use without project" })).toExist();

      yield* router.replace(
        AppRoute.NewThread({
          search: { prompt: "Hello", repo: "https://bitbucket.org/acme/gadgets" },
        }),
      );
      yield* play
        .expect(Locator.text("You don't have bitbucket.org/acme/gadgets", { exact: false }))
        .toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Clone bitbucket.org/acme/gadgets" }))
        .toExist();

      yield* router.replace(AppRoute.NewThread({ search: { pr: "not-a-pull-request" } }));
      yield* play.expect(Locator.text("Could not open the link", { exact: false })).toExist();
      yield* play
        .expect(
          Locator.text("This link names a pull request T3 Code cannot read.", { exact: false }),
        )
        .toExist();
    }).pipe(Effect.provide(linkApp("/new?prompt=Hello&repo=acme/gadgets"))),
);

/** acme/widgets on both machines, where this one's only provider is signed out. */
const signedOutHereLinkApp = (url: string) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: {
        serverConfig: {
          providers: [
            provider({ ...CODEX_ENCODED, status: "error", auth: { status: "unauthenticated" } }),
          ],
        },
        shell: { projects: [project({ id: "proj-1", repositoryIdentity: widgets })] },
      },
      saved: [
        {
          environmentId: EnvironmentId.make("build-box"),
          label: "Build box",
          serverConfig: { providers: [codex] },
          shell: {
            projects: [
              project({
                id: "proj-box",
                workspaceRoot: "/srv/widgets",
                repositoryIdentity: widgets,
              }),
            ],
          },
        },
      ],
    }),
    TestGlobalEvents.layer,
  );

it.effect("a prompt link opens its draft on the machine with a usable provider, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Fix the flaky test", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Run on" })).toHaveText("Build box");
  }).pipe(
    Effect.provide(signedOutHereLinkApp("/new?prompt=Fix%20the%20flaky%20test&repo=acme/widgets")),
  ),
);

it.effect("a prompt link skips an archived project of the repository, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("You don't have acme/widgets", { exact: false })).toExist();
  }).pipe(Effect.provide(linkApp("/new?prompt=Hello&repo=acme/widgets", { archived: true }))),
);

it.effect("a pull request link with no thread asks before checking out, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    // Checkout runs the project's setup from the pull request's code, so the link only asks.
    yield* play.expect(Locator.text("Check out acme/widgets#7?", { exact: false })).toExist();
    assert.match(router.location().url, /^\/new\?/);
    yield* play.click(HtmlLocator.role("button", { name: "Check out" }));
    yield* play.expect(Locator.text("Prompt added from a link", { exact: false })).toExist();
    assert.notMatch(router.location().url, /^\/new/);
    yield* play.expect(Locator.text("Review the change", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/new?prompt=Review%20the%20change&pr=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F7",
          primary: {
            shell: { projects: [project({ id: "proj-1", repositoryIdentity: widgets })] },
            pullRequests: {
              entries: [
                pullRequest({ number: 7, repository: "acme/widgets", headBranch: "fix/flake" }),
              ],
            },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect(
  "a prompt link to a pull request's thread asks before replacing a draft holding only pasted keys (#62328)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const registry = yield* AtomRegistry.AtomRegistry;
      const key = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-1"),
      });
      registry.set(DraftPendingKeys.family(key), [
        {
          id: 1,
          name: "OPENAI_API_KEY",
          value: Redacted.make("sk-fake-0123456789"),
          text: Redacted.make("OPENAI_API_KEY=sk-fake-0123456789"),
        },
      ]);
      yield* (yield* Router.Router).replace(
        AppRoute.NewThread({
          search: {
            prompt: "Review the change",
            pr: "https://github.com/acme/widgets/pull/7",
          },
        }),
      );
      yield* play
        .expect(
          Locator.text("This thread already has a draft. Replace it with the linked prompt?", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Open thread" }));
      assert.strictEqual((yield* Router.Router).location().url, "/local/thread-1");
      assert.lengthOf(registry.get(DraftPendingKeys.family(key)), 1);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                projects: [project({ id: "proj-1", repositoryIdentity: widgets })],
                threads: [
                  thread({
                    id: "thread-1",
                    projectId: "proj-1",
                    pullRequests: [
                      {
                        host: "github.com",
                        repository: "acme/widgets",
                        number: 7,
                        url: "https://github.com/acme/widgets/pull/7",
                        source: "agent",
                        linkedAt: "2026-01-01T00:00:00.000Z",
                        snapshot: null,
                        stack: null,
                      },
                    ],
                  }),
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a prompt link to a self-hosted Forgejo opens the project checked out from it, as apps/web (#70276)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Prompt added from a link", { exact: false })).toExist();
      assert.match((yield* Router.Router).location().url, /^\/draft\//);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/new?prompt=Review&repo=https%3A%2F%2Fgit.example.com%2Facme%2Fweb",
            primary: {
              shell: {
                projects: [
                  project({
                    id: "proj-1",
                    repositoryIdentity: {
                      canonicalKey: "git.example.com/acme/web",
                      locator: {
                        source: "git-remote",
                        remoteName: "origin",
                        remoteUrl: "https://git.example.com/acme/web.git",
                      },
                      provider: "forgejo",
                      webUrl: "https://git.example.com/acme/web",
                    },
                  }),
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
