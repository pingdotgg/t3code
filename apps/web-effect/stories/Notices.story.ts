import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import * as TestClock from "effect/testing/TestClock";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute, DraftId } from "../src/routes.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import type { PageStorage } from "../testkit/FakeBrowser.ts";
import { project } from "../testkit/FakeServer.ts";
import {
  makePlayApp,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
  type PlayAppOptions,
} from "../testkit/PlayApp.ts";
import { connectDevice } from "../testkit/server/Access.ts";

const STUDIO = EnvironmentId.make("studio");
// TestHost runs no transitions, so a closed toast stays in its exit.
const closing = Locator.attr("data-ending-style", "");
const studioNotice = Locator.text("Permissions have changed for Studio", { exact: false });

const app = (options: PlayAppOptions = {}) =>
  Layer.mergeAll(makePlayApp(options), TestGlobalEvents.layer);

// Studio was paired before permissions split: its session carries only the old scopes.
const legacyStudio = (storage?: PageStorage) =>
  app({
    ...(storage === undefined ? {} : { storage }),
    saved: [
      {
        environmentId: STUDIO,
        label: "Studio",
        transport: (host) =>
          host.setSessionOverride({
            authenticated: true,
            permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          }),
      },
    ],
  });

it.effect(
  "a connection on the old permissions asks to pair again, and Open Sharing & access goes there",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(studioNotice).toExist();
      yield* play
        .expect(
          Locator.text(
            "This connection still uses the old permissions, so some actions may no longer be available. Pair again using a new link with the permissions you need.",
            { exact: false },
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Open Sharing & access" }));
      yield* play.expect(closing).toExist();
      assert.match((yield* Router.Router).location().url, /^\/settings\/access/);
    }).pipe(Effect.provide(legacyStudio())),
);

it.effect("a dismissed permissions notice stays dismissed on the next visit", () =>
  Effect.gen(function* () {
    const stored = yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(studioNotice).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
      yield* play.expect(closing).toHaveCount(1);
      return yield* storedLocally;
    }).pipe(Effect.scoped, Effect.provide(legacyStudio()));

    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Studio", { exact: false })).toExist();
      yield* play.expect(studioNotice).toBeAbsent();
    }).pipe(Effect.scoped, Effect.provide(legacyStudio(stored)));
  }),
);

it.effect("the previous version's threads show a toast while they migrate, closing when done", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const server = (yield* PlayServers).primary;
    yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toExist();
    server.serverUpdates.reportLegacyThreadMigration({ status: "running", totalThreadCount: 1234 });
    yield* play
      .expect(Locator.text("Migrating 1,234 threads from the previous version", { exact: false }))
      .toExist();
    server.serverUpdates.reportLegacyThreadMigration({
      status: "complete",
      totalThreadCount: 1234,
    });
    yield* play.expect(closing).toExist();
  }).pipe(Effect.provide(app())),
);

// apps/web's watermark: the newest device approval each environment's toast announced.
const SEEN_KEY = "t3code:connect-devices-seen-through";
const newDevice = Locator.text("New device signed in to Local", { exact: false });

it.effect(
  "a device that got in without approval is announced once, past what apps/web already announced",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(newDevice).toExist();
      yield* play
        .expect(
          Locator.text("Kitchen iPad connected through T3 Connect. Not you? Review it.", {
            exact: false,
          }),
        )
        .toExist();
      // The watermark moved on, so a reload doesn't announce it again.
      assert.deepStrictEqual((yield* storedLocally).local?.[SEEN_KEY], `{"local":2000}`);
    }).pipe(
      Effect.provide(
        app({
          storage: { local: { [SEEN_KEY]: JSON.stringify({ local: 1000 }) } },
          primary: {
            access: {
              connectDevices: [
                connectDevice("old", "Office laptop", "1970-01-01T00:00:01.000Z"),
                connectDevice("new", "Kitchen iPad", "1970-01-01T00:00:02.000Z"),
              ],
            },
          },
        }),
      ),
    ),
);

it.effect("the first look announces nothing, and a device that joins after it is announced", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Local", { exact: false })).toExist();
    yield* play.expect(newDevice).toBeAbsent();
    yield* (yield* PlayServers).primary.access.connect(
      connectDevice("new", "Kitchen iPad", "1970-01-01T00:00:02.000Z"),
    );
    yield* play.expect(newDevice).toExist();
  }).pipe(
    Effect.provide(
      app({
        primary: {
          access: {
            connectDevices: [connectDevice("old", "Office laptop", "1970-01-01T00:00:01.000Z")],
          },
        },
      }),
    ),
  ),
);

const GADGETS = ProjectId.make("proj-2");
const failedClone: ProjectCloneSnapshot = {
  projectId: GADGETS,
  remoteUrl: "https://github.com/acme/gadgets.git",
  destinationPath: "/workspace/gadgets",
  repository: null,
  phase: "failed",
  stage: "receiving",
  percent: null,
  detail: null,
  error: "Repository not found.",
  startedAt: "2026-12-10T12:00:00.000Z",
  endedAt: "2026-12-10T12:00:05.000Z",
  sequence: 2,
};
const gadgetsDraft = (threadId: string) => ({
  threadId,
  environmentId: PRIMARY_ENVIRONMENT_ID,
  projectId: GADGETS,
  createdAt: "2026-12-10T12:00:00.000Z",
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  envMode: "local",
  startFromOrigin: false,
  promotedTo: null,
});
const DRAFTS_KEY = "t3code:composer-drafts:v1";
const storedDrafts = Effect.map(storedLocally, (storage) => {
  const saved = JSON.parse(storage.local?.[DRAFTS_KEY] ?? "{}");
  return {
    threads: Object.keys(saved.state?.draftThreadsByThreadKey ?? {}),
    prompts: saved.state?.draftsByThreadKey ?? {},
  };
});

it.effect(
  "Remove project on a failed clone's toast clears its empty drafts and leaves the open one, keeping a prompt, as apps/web (#68834)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(Locator.text("Failed to clone gadgets", { exact: false })).toExist();
      // The toast stays while its project's empty draft opens.
      yield* router.push(AppRoute.Draft({ params: { draftId: DraftId.make("draft-empty") } }));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "toast"),
          HtmlLocator.role("button", { name: "Remove project" }),
        ),
      );
      assert.notMatch(router.location().url, /draft-empty/);
      const drafts = yield* storedDrafts;
      assert.notInclude(drafts.threads, "draft-empty");
      assert.include(drafts.threads, "draft-kept");
      assert.strictEqual(drafts.prompts["draft-kept"]?.prompt, "Plan the next project");
    }).pipe(
      Effect.provide(
        app({
          url: "/local/thread-1",
          primary: {
            shell: {
              projects: [
                project({ id: "proj-1" }),
                project({ id: "proj-2", title: "gadgets", workspaceRoot: "/workspace/gadgets" }),
              ],
            },
            workspace: { clones: [failedClone] },
          },
          storage: {
            local: {
              [DRAFTS_KEY]: JSON.stringify({
                version: 9,
                state: {
                  draftsByThreadKey: {
                    "draft-kept": { prompt: "Plan the next project", attachments: [] },
                  },
                  draftThreadsByThreadKey: {
                    "draft-empty": gadgetsDraft("thread-draft-empty"),
                    "draft-kept": gadgetsDraft("thread-draft-kept"),
                  },
                  logicalProjectDraftThreadKeyByLogicalProjectKey: {},
                },
              }),
            },
          },
        }),
      ),
    ),
);

const gadgetsStorage = {
  local: {
    [DRAFTS_KEY]: JSON.stringify({
      version: 9,
      state: {
        draftsByThreadKey: {
          "draft-kept": { prompt: "Plan the next project", attachments: [] },
        },
        draftThreadsByThreadKey: {
          "draft-empty": gadgetsDraft("thread-draft-empty"),
          "draft-kept": gadgetsDraft("thread-draft-kept"),
        },
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
    }),
  },
};

it.effect(
  "Remove project on a failed clone's composer banner removes it, clears its empty drafts and leaves the open one, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const banner = Locator.attr("data-slot", "composer-banner");
      yield* play
        .expect(Locator.inside(banner, Locator.text("Failed to clone gadgets", { exact: false })))
        .toExist();
      yield* play.click(
        Locator.inside(banner, HtmlLocator.role("button", { name: "Remove project" })),
      );
      const { mutations } = (yield* PlayServers).primary.projects;
      // Unforced, so a thread made since the failed clone is never deleted with it.
      assert.deepInclude(
        mutations.map((mutation) => ({ type: mutation.type, projectId: mutation.projectId })),
        { type: "project.delete", projectId: GADGETS },
      );
      assert.notMatch(router.location().url, /draft-empty/);
      const drafts = yield* storedDrafts;
      assert.notInclude(drafts.threads, "draft-empty");
      assert.include(drafts.threads, "draft-kept");
    }).pipe(
      Effect.provide(
        app({
          url: "/draft/draft-empty",
          primary: {
            shell: {
              projects: [
                project({ id: "proj-1" }),
                project({ id: "proj-2", title: "gadgets", workspaceRoot: "/workspace/gadgets" }),
              ],
            },
            workspace: { clones: [failedClone] },
          },
          storage: gadgetsStorage,
        }),
      ),
    ),
);

const ignoredEntry = (index: number, command: string) =>
  ({
    kind: "keybindings.invalid-entry",
    message: `Unknown command ${command}`,
    index,
    entry: { key: `mod+shift+${index}`, command },
    invalidField: "command",
  }) as const;
const ignoredTitle = Locator.text("Some keybindings were ignored", { exact: false });

it.effect(
  "keybindings the server ignored warn with three of them and how many more, and Show in Settings opens Needs attention, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(ignoredTitle).toExist();
      yield* play.expect(Locator.text("chat.one")).toExist();
      yield* play.expect(Locator.text("chat.three")).toExist();
      yield* play.expect(Locator.text("chat.four")).toBeAbsent();
      yield* play.expect(Locator.text("1 more")).toExist();
      yield* play
        .expect(Locator.text("This version of T3 Code has no command with this name."))
        .toHaveCount(3);
      yield* play.click(HtmlLocator.role("button", { name: "Show in Settings" }));
      yield* play.expect(closing).toExist();
      assert.match((yield* Router.Router).location().url, /^\/settings\/keybindings/);
      yield* play.expect(HtmlLocator.role("region", { name: "Needs attention" })).toExist();
    }).pipe(
      Effect.provide(
        app({
          primary: {
            serverConfig: {
              issues: [
                ignoredEntry(0, "chat.one"),
                ignoredEntry(1, "chat.two"),
                ignoredEntry(2, "chat.three"),
                ignoredEntry(3, "chat.four"),
              ],
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a keybindings warning shows only for new problems and closes once they are fixed, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toExist();
      yield* play.expect(ignoredTitle).toBeAbsent();

      const reload = (issues: ReadonlyArray<ReturnType<typeof ignoredEntry>>) =>
        server.host.pushServerConfig({
          version: 1,
          type: "keybindingsUpdated",
          payload: { keybindings: server.host.serverConfig.keybindings, issues },
        });
      reload([ignoredEntry(0, "chat.one"), ignoredEntry(1, "chat.two")]);
      yield* play.expect(ignoredTitle).toExist();
      // Fixing one of two leaves the warning; fixing the last closes it.
      reload([ignoredEntry(0, "chat.two")]);
      yield* play.expect(closing).toBeAbsent();
      reload([]);
      yield* play.expect(closing).toExist();
    }).pipe(Effect.provide(app())),
);

it.effect(
  "a keybindings warning closes once it has been seen for 15 seconds, not while the page is hidden, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(ignoredTitle).toExist();
      yield* TestClock.adjust("5 seconds");
      yield* TestHost.setVisible(false);
      yield* TestClock.adjust("1 minute");
      yield* play.expect(closing).toBeAbsent();
      yield* TestHost.setVisible(true);
      yield* TestClock.adjust("9900 millis");
      yield* play.expect(closing).toBeAbsent();
      yield* TestClock.adjust("200 millis");
      yield* play.expect(closing).toExist();
    }).pipe(
      Effect.provide(app({ primary: { serverConfig: { issues: [ignoredEntry(0, "chat.one")] } } })),
    ),
);

it.effect("a keybindings file that is not a list says it couldn't be read, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Couldn’t read your keybindings", { exact: false })).toExist();
    yield* play
      .expect(
        Locator.text("The file is not a valid JSON list, so the default shortcuts are in use."),
      )
      .toExist();
  }).pipe(
    Effect.provide(
      app({
        primary: {
          serverConfig: {
            issues: [{ kind: "keybindings.malformed-config", message: "Expected an array" }],
          },
        },
      }),
    ),
  ),
);
