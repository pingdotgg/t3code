import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { PROJECT_TRACKED_FOLDERS_MAX } from "@t3tools/contracts/project";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute, DraftId, threadRoute } from "../src/routes.ts";
import { draftSessionStore, type DraftSession } from "../src/components/newThread/draftSession.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import { scopeProjectKey } from "../src/components/settings/CoreScopeSentence.ts";
import type { ProjectItem } from "../src/model.ts";
import {
  DEFAULT_CAPABILITIES,
  makePlayApp,
  type PlayHost,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const archived = (id: string, title: string, day: number) =>
  thread({
    id,
    projectId: "proj-1",
    title,
    archivedAt: DateTime.makeUnsafe(`2026-11-${day}T10:00:00.000Z`),
  });

it.effect("the Archive unarchives a thread and deletes one only once confirmed", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Old spike", { exact: false })).toExist();
    const unarchive = HtmlLocator.role("button", { name: "Unarchive Old spike" });
    yield* play.click(unarchive);
    yield* play.expect(unarchive).toBeAbsent();
    // Back among the live threads.
    yield* play.expect(HtmlLocator.role("button", { name: /^Old spike/ })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Delete Refactor auth" }));
    yield* play.expect(Locator.text('Delete thread "Refactor auth"?', { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Delete Refactor auth" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Delete Refactor auth" }));
    yield* play.click(HtmlLocator.role("button", { name: "Confirm" }));
    yield* play.expect(Locator.text("No archived threads", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/archived",
          primary: {
            shell: {
              threads: [archived("t-1", "Old spike", 20), archived("t-2", "Refactor auth", 21)],
            },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

const projectKey = encodeURIComponent(
  scopeProjectKey({
    environmentId: PRIMARY_ENVIRONMENT_ID,
    id: ProjectId.make("proj-1"),
    workspaceRoot: "/workspace/codething-mvp",
  } as ProjectItem),
);
const otherProjectKey = encodeURIComponent(
  scopeProjectKey({
    environmentId: PRIMARY_ENVIRONMENT_ID,
    id: ProjectId.make("proj-2"),
    workspaceRoot: "/workspace/infra",
  } as ProjectItem),
);
const settingsApp = (url: string, primary: Omit<PlayHost, "environmentId"> = {}) =>
  Layer.mergeAll(makePlayApp({ url, primary }), TestGlobalEvents.layer);

it.effect(
  "a project renames (Escape cancels, #61128), pins and gets an action; All projects edits the defaults",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const host = (yield* PlayServers).primary.host;
      const name = HtmlLocator.label("Project name");
      yield* play.type(name, " renamed");
      yield* play.keydown(name, "Escape");
      yield* play.expect(name).toHaveValue("codething-mvp");
      yield* play.change(name, "Codething");
      yield* play.click(HtmlLocator.role("switch", { name: "Pin project" }));
      yield* play.click(HtmlLocator.role("button", { name: "Add" }));
      yield* play.type(HtmlLocator.label("Name"), "Dev server");
      yield* play.type(HtmlLocator.label("Command"), "bun run dev");
      yield* play.click(Locator.text("Save action", { exact: false }));
      yield* play.expect(Locator.text("bun run dev", { exact: false })).toExist();
      const shell = (yield* PlayServers).primary.shell.current();
      assert.strictEqual(shell.projects[0]?.title, "Codething");
      assert.deepStrictEqual(
        (
          host.serverConfig.settings.projectSettingsOverrides[ProjectId.make("proj-1")]
            ?.defaultProjectScripts ?? []
        ).map((script) => script.id),
        ["dev-server"],
      );

      yield* router.push(AppRoute.SettingsSection({ params: { section: "projects" } }));
      yield* play.expect(Locator.text("Default actions", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Add" }));
      yield* play.type(HtmlLocator.label("Name"), "Lint");
      yield* play.type(HtmlLocator.label("Command"), "bun lint");
      yield* play.click(Locator.text("Save action", { exact: false }));
      yield* play.expect(Locator.text("bun lint", { exact: false })).toExist();
      // Delete asks about the saved action, not a name typed since.
      yield* play.click(HtmlLocator.role("button", { name: "Edit Lint" }));
      yield* play.type(HtmlLocator.label("Name"), "Format");
      yield* play.click(HtmlLocator.role("button", { name: "Delete" }));
      yield* play.expect(Locator.text('Delete action "Lint"?', { exact: false })).toExist();
      assert.deepStrictEqual(
        host.serverConfig.settings.defaultProjectScripts.map((script) => script.id),
        ["lint"],
      );
    }).pipe(Effect.provide(settingsApp(`/settings/projects?project=${projectKey}`))),
);

it.effect("removing a project counts its threads and names them to the server", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Remove project" }));
    yield* play
      .expect(
        Locator.text('Remove project "codething-mvp" and delete its 1 thread?', { exact: false }),
      )
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Remove project" })).toBeAbsent();
    assert.isEmpty((yield* PlayServers).primary.shell.current().projects);
  }).pipe(Effect.provide(settingsApp(`/settings/projects?project=${projectKey}`))),
);

it.effect("a removal that finishes after leaving for another project stays on that project", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const release = (yield* PlayServers).primary.projects.holdDeletes();
    yield* play.click(HtmlLocator.role("button", { name: "Remove project" }));
    yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
    yield* router.push(
      AppRoute.SettingsSection({
        params: { section: "projects" },
        search: { project: decodeURIComponent(otherProjectKey) },
      }),
    );
    yield* play.expect(HtmlLocator.label("Project name")).toHaveValue("infra");
    yield* release;
    yield* play.expect(Locator.text("codething-mvp", { exact: false })).toBeAbsent();
    yield* play.expect(HtmlLocator.label("Project name")).toHaveValue("infra");
  }).pipe(
    Effect.provide(
      settingsApp(`/settings/projects?project=${projectKey}`, {
        shell: {
          projects: [
            project({ id: "proj-1" }),
            project({ id: "proj-2", title: "infra", workspaceRoot: "/workspace/infra" }),
          ],
        },
      }),
    ),
  ),
);

it.effect("a project is removed from the settings project list, once confirmed (#64011)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const remove = HtmlLocator.role("button", { name: "Remove codething-mvp" });
    yield* play.click(remove);
    yield* play
      .expect(
        Locator.text('Remove project "codething-mvp" and delete its 1 thread?', { exact: false }),
      )
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
    yield* play.expect(remove).toBeAbsent();
    assert.isEmpty((yield* PlayServers).primary.shell.current().projects);
  }).pipe(Effect.provide(settingsApp("/settings/projects"))),
);

const widgets = {
  canonicalKey: "github.com/acme/widgets",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/widgets.git",
  },
  displayName: "acme/widgets",
};

const draftOn = (projectId: string): DraftSession => ({
  environmentId: EnvironmentId.make(PRIMARY_ENVIRONMENT_ID),
  projectId: ProjectId.make(projectId),
  scratch: false,
  pickedModel: null,
  extraModels: [],
  interactionMode: "default",
  runtimeMode: null,
  envMode: "local",
  selectedBranch: null,
  startFromOrigin: false,
  worktreePath: null,
  worktreeRepositories: null,
  environmentSelection: "auto",
  loadBalancedEnvironmentId: null,
});

it.effect(
  "removing a project that stops partway keeps a removed checkout's draft on the checkout left, as apps/web (#65295)",
  () =>
    Effect.gen(function* () {
      const draft = draftSessionStore(DraftId.make("draft-1"));
      draft.write(draftOn("proj-1"));
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      (yield* PlayServers).primary.projects.refuseDeletes("proj-2");
      yield* play.click(HtmlLocator.role("button", { name: "Remove codething-mvp" }));
      yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
      yield* play.expect(Locator.text("shutting down", { exact: false })).toExist();
      assert.deepStrictEqual(
        (yield* PlayServers).primary.shell.current().projects.map((row) => row.id),
        [ProjectId.make("proj-2")],
      );
      assert.strictEqual(Option.getOrThrow(draft.read()).projectId, "proj-2");
    }).pipe(
      Effect.provide(
        settingsApp("/settings/projects", {
          capabilities: { ...DEFAULT_CAPABILITIES, repositoryIdentity: true },
          shell: {
            projects: [
              project({ id: "proj-1", repositoryIdentity: widgets }),
              project({
                id: "proj-2",
                workspaceRoot: "/workspace/widgets-2",
                repositoryIdentity: widgets,
              }),
            ],
          },
        }),
      ),
    ),
);

it.effect("a project's worktree reset clears its override instead of pinning the default", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const host = (yield* PlayServers).primary.host;
    const reset = HtmlLocator.role("button", { name: "Reset Worktree branch naming to default" });
    yield* play.click(reset);
    yield* play.expect(reset).toBeAbsent();
    const overrides =
      host.serverConfig.settings.projectSettingsOverrides[ProjectId.make("proj-1")] ?? {};
    assert.isFalse(Object.hasOwn(overrides, "branchNamingMode"));
    assert.isTrue(overrides.newWorktreesStartFromOrigin);
  }).pipe(
    Effect.provide(
      settingsApp(`/settings/worktrees?project=${projectKey}`, {
        serverConfig: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [ProjectId.make("proj-1")]: {
                branchNamingMode: "semantic",
                newWorktreesStartFromOrigin: true,
              },
            },
          },
        },
      }),
    ),
  ),
);

it.effect(
  "maintenance holds a rule's stepped age until it is left, runs cleanup, saves background and feedback settings, and opens diagnostics [#59839]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const host = (yield* PlayServers).primary.host;
      yield* play
        .expect(Locator.text("Turn on a cleanup rule to use this.", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Delete old rotated logs" }));
      const age = HtmlLocator.label("Delete old rotated logs in days");
      // An input method's Escape leaves the age being switched on.
      yield* play.keydown(age, "Escape", { composing: true });
      yield* play.expectIgnored();
      yield* play.keydown(age, "ArrowUp");
      yield* play
        .expect(Locator.text("Turn on a cleanup rule to use this.", { exact: false }))
        .toExist();
      yield* play.blur(age);
      yield* play.click(HtmlLocator.role("button", { name: "Delete now" }));
      yield* play.expect(Locator.text("0 removed, 0 kept", { exact: false })).toExist();

      // Escape discards an unsaved edit to the saved age.
      // The row handles Escape; the test host stops a key at the age field's own handler.
      const row = Locator.make("the age's row", (root) =>
        Locator.all(root, Locator.className("gap-3"))
          .filter((node) => Locator.query(node, age) !== undefined)
          .slice(-1),
      );
      yield* play.focus(age);
      yield* play.type(age, "1");
      yield* play.keydown(row, "Escape");
      yield* play.expect(age).toHaveValue("9");

      yield* play.click(HtmlLocator.role("switch", { name: "Keep awake while agents work" }));
      yield* play.click(HtmlLocator.role("combobox", { name: "Background activity profile" }));
      yield* play.click(HtmlLocator.role("option", { name: "Advanced" }));
      yield* play.keydown(HtmlLocator.label("Git fetch interval in seconds"), "ArrowUp");
      yield* play.click(HtmlLocator.label("Pause on battery"));
      const feedback = HtmlLocator.role("combobox", { name: "Agent feedback" });
      yield* play.expect(feedback).toHaveText("When I ask");
      yield* play.click(feedback);
      yield* play.click(HtmlLocator.role("option", { name: "Off" }));

      const settings = host.serverConfig.settings;
      assert.strictEqual(settings.storageCleanup.logsAfterDays, 9);
      assert.isFalse(settings.keepAwakeWhileAgentsWork);
      assert.strictEqual(settings.backgroundActivity.profile, "custom");
      assert.isTrue(settings.backgroundActivity.overrides.pauseWhenOnBattery);
      assert.strictEqual(settings.agentFeedback.mode, "off");

      yield* play.click(HtmlLocator.role("button", { name: "View diagnostics" }));
      assert.strictEqual(router.location().url, "/settings/diagnostics");
      yield* play.expect(Locator.text("Native healthy", { exact: false })).toExist();
      yield* play.expect(Locator.text("rg", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Collapse codex" }));
      yield* play.expect(Locator.text("rg", { exact: false })).toBeAbsent();
    }).pipe(
      Effect.provide(
        settingsApp("/settings/maintenance", {
          capabilities: { ...DEFAULT_CAPABILITIES, agentFeedback: true },
        }),
      ),
    ),
);

it.effect(
  "a project icon is picked from Lucide or emoji, kept when the custom box empties (#56193), saved by Enter (#56374), a non-emoji refused, and a right-to-left name previewed in its direction (#56554)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      const custom = HtmlLocator.label("Custom emoji");
      const save = HtmlLocator.role("button", { name: "Save icon" });
      yield* play.click(HtmlLocator.role("button", { name: "Choose a project icon" }));
      // The preview names the project in its own direction.
      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role("dialog", { name: /icon/i }),
            Locator.and(Locator.text("مشروع الإطلاق"), Locator.attr("dir", "rtl")),
          ),
        )
        .toExist();
      yield* play.type(HtmlLocator.label("Search Lucide icons"), "data");
      yield* play.click(HtmlLocator.label("Database"));
      yield* play.type(HtmlLocator.label("Search Lucide icons"), "");
      yield* play.expect(HtmlLocator.label("Database")).toHaveAttribute("aria-pressed", "true");

      yield* play.click(HtmlLocator.role("button", { name: "Emoji" }));
      yield* play.type(custom, "abc");
      yield* play.expect(custom).toHaveAttribute("aria-invalid", "true");
      yield* play.expect(save).toHaveAttribute("disabled");
      yield* play.click(HtmlLocator.label("Rocket"));
      yield* play.type(custom, "🦊");
      yield* play.type(custom, "");
      yield* play.expect(HtmlLocator.label("Rocket")).toHaveAttribute("aria-pressed", "true");
      yield* play.type(custom, "🦊");
      yield* play.keydown(custom, "Enter");
      yield* play.expect(save).toBeAbsent();
      assert.deepInclude(
        servers.primary.projects.mutations.map((mutation) =>
          mutation.type === "project.update" ? mutation.projectIcon : undefined,
        ),
        { kind: "emoji", emoji: "🦊" },
      );
    }).pipe(
      Effect.provide(
        settingsApp(`/settings/projects?project=${projectKey}`, {
          shell: { projects: [project({ id: "proj-1", title: "مشروع الإطلاق" })] },
        }),
      ),
    ),
);

it.effect("a project's own worktree cleanup rules leave the environment's alone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const host = (yield* PlayServers).primary.host;
    yield* play.click(HtmlLocator.role("combobox", { name: "Automatic worktree cleanup" }));
    yield* play.click(HtmlLocator.role("option", { name: "Custom" }));
    yield* play.click(HtmlLocator.role("switch", { name: "Delete merged worktrees" }));
    yield* play
      .expect(Locator.text("Use these rules for this project.", { exact: false }))
      .toExist();
    const settings = host.serverConfig.settings;
    const own = settings.projectSettingsOverrides[ProjectId.make("proj-1")]?.worktreeCleanup;
    assert.strictEqual(own?.mode, "custom");
    assert.strictEqual(
      own?.mode === "custom" ? own.rules.worktreeOnMerge : undefined,
      !settings.storageCleanup.worktreeOnMerge,
    );
    assert.deepStrictEqual(settings.storageCleanup, DEFAULT_SERVER_SETTINGS.storageCleanup);
  }).pipe(
    Effect.provide(
      settingsApp(`/settings/worktrees?project=${projectKey}`, {
        capabilities: {
          ...DEFAULT_CAPABILITIES,
          storageCleanup: true,
          projectWorktreeCleanup: true,
        },
      }),
    ),
  ),
);

it.effect(
  "a project imports t3.json's actions, binds a shortcut to its own, and approves the worktree layout's create command",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(HtmlLocator.role("button", { name: /Import scripts/ }));
      yield* play.click(HtmlLocator.role("menuitem", { name: /^Install/ }));
      yield* play.click(HtmlLocator.role("button", { name: "Add" }));
      yield* play.type(HtmlLocator.label("Name"), "Dev");
      yield* play.type(HtmlLocator.label("Command"), "bun run dev");
      yield* play.keydown(HtmlLocator.label("Keybinding"), "d", { meta: true, shift: true });
      yield* play.click(Locator.text("Save action", { exact: false }));
      yield* play.click(HtmlLocator.role("button", { name: "Approve the create command" }));
      yield* play.expect(Locator.text("Approved", { exact: false })).toExist();
      assert.deepStrictEqual(
        (yield* PlayServers).primary.settings.keybindingWrites.map(({ key, command }) => [
          command,
          key,
        ]),
        [["script.dev.run", "mod+shift+d"]],
      );
      assert.deepStrictEqual(
        (
          host.serverConfig.settings.projectSettingsOverrides[ProjectId.make("proj-1")]
            ?.defaultProjectScripts ?? []
        ).map((script) => [script.id, script.runOnWorktreeCreate]),
        [
          ["install", true],
          ["dev", false],
        ],
      );
    }).pipe(
      Effect.provide(
        settingsApp(`/settings/projects?project=${projectKey}`, {
          workspace: {
            files: {
              "t3.json": `{"scripts":[{"name":"Install","command":"bun install","runOnWorktreeCreate":true}],"worktreeLayout":{"create":"./scripts/new-worktree.sh"}}`,
            },
          },
          projects: {
            layoutCommands: [{ kind: "create", command: "./scripts/new-worktree.sh" }],
          },
        }),
      ),
    ),
);

it.effect(
  "dismissing the large-database notice is kept for this machine, as apps/web keeps it",
  () =>
    Effect.gen(function* () {
      const notice = Locator.text("t3 doctor --compact", { exact: false });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
          yield* play.expect(notice).toExist();
          yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
          yield* play.expect(notice).toBeAbsent();
        }),
      );
      assert.deepStrictEqual(
        (yield* storedLocally).local?.["database-storage-notice-dismissed"],
        `["other-environment","${PRIMARY_ENVIRONMENT_ID}"]`,
      );
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Diagnostics", { exact: false })).toExist();
      yield* play.expect(notice).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/maintenance",
            storage: {
              local: { "database-storage-notice-dismissed": JSON.stringify(["other-environment"]) },
            },
            primary: {
              diagnostics: {
                databaseStorage: {
                  databaseBytes: 8 * 1024 ** 3,
                  reclaimableBytes: 4 * 1024 ** 3,
                  incrementalVacuumEnabled: false,
                  compactCommand: "t3 doctor --compact",
                },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "switching on a retention rule and clicking away saves its first age and keeps it on, as apps/web (#65049)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const rule = HtmlLocator.role("switch", { name: "Delete old browser artifacts" });
      yield* play.click(rule);
      yield* play.expect(HtmlLocator.label("Delete old browser artifacts in days")).toBeFocused();
      yield* play.click(Locator.text("Delete saved browser captures", { exact: false }));
      yield* play.expect(rule).toBeChecked();
      assert.strictEqual(host.serverConfig.settings.storageCleanup.browserArtifactsAfterDays, 8);
    }).pipe(Effect.provide(settingsApp("/settings/maintenance"))),
);

it.effect(
  "the last cleanup's thread names link to threads whose page opens, as apps/web (#63777)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(Locator.text("Last run", { exact: false }));
      yield* play.expect(HtmlLocator.role("link", { name: "Fix the login flow" })).toHaveAttribute(
        "href",
        AppRoute.print(
          threadRoute({
            environmentId: PRIMARY_ENVIRONMENT_ID,
            threadId: ThreadId.make("t-live"),
          }),
        ),
      );
      // An archived thread's page and a deleted one's only redirect home.
      yield* play.expect(Locator.text("Old spike", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("link", { name: "Old spike" })).toBeAbsent();
      yield* play.expect(Locator.text("Deleted experiment", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("link", { name: "Deleted experiment" })).toBeAbsent();
    }).pipe(
      Effect.provide(
        settingsApp("/settings/maintenance", {
          shell: {
            threads: [
              thread({ id: "t-live", projectId: "proj-1", title: "Fix the login flow" }),
              archived("t-old", "Old spike", 20),
            ],
          },
          diagnostics: {
            storageCleanupReport: {
              trigger: "automatic",
              startedAt: "2026-11-27T00:00:00.000Z",
              finishedAt: "2026-11-27T00:00:00.000Z",
              entries: (
                [
                  ["t-live", "Fix the login flow"],
                  ["t-old", "Old spike"],
                  ["t-gone", "Deleted experiment"],
                ] as const
              ).map(([threadId, threadTitle]) => ({
                kind: "worktree" as const,
                outcome: "removed" as const,
                reason: "Merged",
                path: `/home/dev/worktrees/${threadId}`,
                projectPath: null,
                threadId: ThreadId.make(threadId),
                threadTitle,
                bytes: null,
                files: null,
              })),
              counts: { removed: 3, kept: 0, failed: 0 },
              omittedCount: 0,
              bytesFreed: 0,
            },
          },
        }),
      ),
    ),
);

it.effect(
  "signaling a resource monitor process the server no longer matches says it already exited, as apps/web (#67727)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const interrupt = HtmlLocator.role("button", { name: "Send SIGINT" });
      yield* play.expect(interrupt).toExist();
      // The resource monitor's first process; the live process list follows it.
      yield* play.click(
        Locator.make("the resource monitor's first SIGINT", (root) =>
          Locator.all(root, interrupt).slice(0, 1),
        ),
      );
      yield* play.expect(Locator.text("Process already exited", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        settingsApp("/settings/diagnostics", {
          diagnostics: {
            signalRefusal: "Process 4243 no longer matches the selected process identity.",
          },
        }),
      ),
    ),
);

it.effect(
  "opening the logs folder with no editor names the environment, not its ID, as apps/web (#69565)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const open = HtmlLocator.role("button", { name: "Open logs folder" });
      // Enabled once the server config names the folder.
      yield* play.expect(open).toBeEnabled();
      yield* play.click(open);
      // The primary's ID is `local`; its label is `Local`.
      yield* play
        .expect(Locator.text(/^No available editor can open .+ in environment Local\.$/))
        .toExist();
    }).pipe(Effect.provide(settingsApp("/settings/diagnostics"))),
);

const listedFolder = (index: number, discovered: boolean) => ({
  name: `repo-${index}`,
  path: `/workspace/codething-mvp/repo-${index}`,
  state: "git" as const,
  ...(discovered ? { discovered: true } : {}),
});

it.effect(
  "repositories found inside a project leave Add folder open; the limit counts added folders, as apps/web (#70946)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("repo-0", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Add folder" })).toBeEnabled();
    }).pipe(
      Effect.provide(
        settingsApp(`/settings/projects?project=${projectKey}`, {
          workspace: {
            listedFolders: [
              ...Array.from({ length: PROJECT_TRACKED_FOLDERS_MAX }, (_, index) =>
                listedFolder(index, true),
              ),
              listedFolder(PROJECT_TRACKED_FOLDERS_MAX, false),
            ],
          },
        }),
      ),
    ),
);
