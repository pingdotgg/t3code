import { Component, Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ProjectId, ProviderInstanceId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { nextLocalHour } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { memoryEnvironmentId, memoryShell } from "./services/T3Server.test-fixtures.ts";
import { toDateTimeLocalValue } from "./components/settings/DataScheduledTasks.ts";

import { ArchivedSettings } from "./components/settings/ArchivedSettings.ts";
import { LiveShells } from "./queries/LiveShells.ts";
import { DiagnosticsSettings } from "./components/settings/DiagnosticsSettings.ts";
import { MaintenanceSettings } from "./components/settings/MaintenanceSettings.ts";
import { scopeProjectKey } from "./components/settings/CoreScopeSentence.ts";
import { ProjectsSettings } from "./components/settings/ProjectsSettings.ts";
import { loadLocale } from "./i18n/messages.ts";
import { ScheduledTasksSettings } from "./components/settings/ScheduledTasksSettings.ts";
import { SettingsSectionProps } from "./components/settings/SettingsSectionProps.ts";
import { ThreadsSettings } from "./components/settings/ThreadsSettings.ts";
import { WorktreesSettings } from "./components/settings/WorktreesSettings.ts";
import * as SettingsDataApi from "./services/SettingsDataApi.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as Toast from "./ui/Toast.ts";
import * as SettingsDataApiFixtures from "./services/SettingsDataApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { underI18n } from "./i18n/I18n.test-fixtures.ts";

const props: SettingsSectionProps = {
  serverSummary: {
    cwd: "/workspace/codething-mvp",
    environmentId: memoryEnvironmentId,
    providers: [],
  },
  environmentId: null,
  projects: [
    {
      id: ProjectId.make("proj-1"),
      environmentId: memoryEnvironmentId,
      title: "codething-mvp",
      workspaceRoot: "/workspace/codething-mvp",
      defaultProvider: ProviderInstanceId.make("codex"),
      defaultModel: "gpt-5.5",
    },
  ],
};

// The project open in Settings > Projects, as `?project=` names it.
const projectProps: SettingsSectionProps = {
  ...props,
  projectScope: scopeProjectKey(props.projects[0]!),
};

const HostedArchivedSettings = Html.component({
  name: "HostedArchivedSettings",
  props: SettingsSectionProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      Toast.Provider(h, {
        children: [h.div.children(ArchivedSettings(h, { props: h.props }))],
      }),
    // App provides the shell streams the archive reads which threads are live from.
  })
  .pipe(Component.provide(LiveShells.layer));

const HostedScheduledTasksSettings = Html.component({
  name: "HostedScheduledTasksSettings",
  props: SettingsSectionProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    Toast.Provider(h, {
      children: [h.div.children(ScheduledTasksSettings(h, { props: h.props }))],
    }),
});

const HostedProjectsSettings = Html.component({
  name: "HostedProjectsSettings",
  props: SettingsSectionProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => Toast.Provider(h, { children: [ProjectsSettings(h, { props: h.props })] }),
});

// Actions are project-scoped server settings, as apps/web stores them.
const projectScripts = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
  core.serverState.pipe(
    Stream.runHead,
    Effect.map(
      (state) =>
        Option.getOrThrow(state).settings.projectSettingsOverrides[ProjectId.make("proj-1")]
          ?.defaultProjectScripts ?? [],
    ),
  ),
);

const makeTestLayer = (
  seed?: SettingsDataApiFixtures.SettingsDataMemorySeed,
  url = "/settings/threads",
) => LayersFixtures.makeTestWith({ url }, SettingsDataApiFixtures.makeMemory(seed));

const currentSettings = Effect.flatMap(SettingsDataApi.SettingsDataApi, (api) =>
  api.settings.pipe(Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow)),
);

it.effect("threads settings toggle, reset and commit server settings", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(ThreadsSettings), props);

    yield* play.expect(Locator.text("Auto-settle merged threads")).toExist();
    yield* play.click(HtmlLocator.role("switch", { name: "Resume after usage limits" }));
    yield* play
      .expect(HtmlLocator.role("switch", { name: "Resume after usage limits", checked: true }))
      .toExist();

    yield* play.click(HtmlLocator.role("switch", { name: "Auto-settle inactive threads" }));
    yield* play.expect(Locator.text("Days of inactivity before auto-settle")).toBeAbsent();

    yield* play.change(HtmlLocator.label("Add project base directory"), "~/code");
    yield* play.click(HtmlLocator.role("button", { name: "GPT-5.5" }));
    yield* play.type(HtmlLocator.label("Search models"), "haiku");
    yield* play.click(Locator.text("Claude Haiku"));
    yield* play.click(HtmlLocator.role("button", { name: "Remove snooze option 1" }));
    yield* play.click(HtmlLocator.role("button", { name: "Reset snooze options to default" }));

    const settings = yield* currentSettings;
    assert.isTrue(settings.autoResumeLimitedThreads);
    assert.isNull(settings.sidebarAutoSettleAfterDays);
    assert.strictEqual(settings.addProjectBaseDirectory, "~/code");
    assert.strictEqual(settings.defaultModelSelection?.model, "claude-haiku");
    assert.strictEqual(settings.snoozePresets.length, 5);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("a second quick toggle stays on while the first one's save answers", () =>
  Effect.gen(function* () {
    const gates = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    let saves = 0;
    const GatedSaves = Layer.effect(
      SettingsDataApi.SettingsDataApi,
      Effect.map(Effect.service(SettingsDataApi.SettingsDataApi), (api) =>
        SettingsDataApi.SettingsDataApi.of({
          ...api,
          updateSettings: (patch) => {
            const gate = gates[saves++];
            return gate === undefined
              ? api.updateSettings(patch)
              : Effect.andThen(Deferred.await(gate), api.updateSettings(patch));
          },
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(ThreadsSettings), props);
      const resume = (checked: boolean) =>
        HtmlLocator.role("switch", { name: "Resume after usage limits", checked });
      const autoSettle = (checked: boolean) =>
        HtmlLocator.role("switch", { name: "Auto-settle inactive threads", checked });
      yield* play.expect(resume(false)).toExist();
      const settleBefore = (yield* currentSettings).sidebarAutoSettleAfterDays !== null;
      yield* play.click(resume(false));
      yield* play.click(autoSettle(settleBefore));
      for (const gate of gates) {
        yield* Deferred.succeed(gate, undefined);
        yield* play.expect(resume(true)).toExist();
        yield* play.expect(autoSettle(!settleBefore)).toExist();
      }
    }).pipe(Effect.provide(GatedSaves));
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("text generation settings skip a provider the project turned off (#46632)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(ThreadsSettings), projectProps);
    const picker = HtmlLocator.role("button", { name: "Claude Haiku" });

    yield* play.expect(picker).toHaveText("Claude Haiku");
    yield* play.click(picker);
    yield* play.expect(HtmlLocator.role("option", { name: "Claude Haiku, Claude" })).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: "GPT-5.5, Codex" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      makeTestLayer({
        settings: {
          textGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.5",
          },
          projectSettingsOverrides: {
            [ProjectId.make("proj-1")]: {
              providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
            },
          },
        },
      }),
    ),
  ),
);

it.effect("archived threads unarchive and confirm before deleting", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedArchivedSettings), props);

    yield* play.expect(Locator.text("Old spike")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Unarchive Old spike" }));
    yield* play.expect(Locator.text("Old spike")).toBeAbsent();

    // Cancelling keeps the thread and lets the delete be asked again.
    yield* play.click(HtmlLocator.role("button", { name: "Delete Refactor auth" }));
    yield* play.expect(Locator.text('Delete thread "Refactor auth"?')).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    yield* play.expect(Locator.text("Refactor auth")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Delete Refactor auth" }));
    yield* play.click(HtmlLocator.role("button", { name: "Confirm" }));
    yield* play.expect(Locator.text("No archived threads")).toExist();
    // apps/web's empty Archive page says how threads get there.
    yield* play.expect(Locator.text("From its menu in the sidebar.")).toExist();
  }).pipe(
    Effect.provide(
      makeTestLayer({
        archivedThreads: [
          {
            id: ThreadId.make("t-1"),
            projectId: ProjectId.make("proj-1"),
            title: "Old spike",
            archivedAt: "2026-11-20T10:00:00.000Z",
            createdAt: "2026-11-01T10:00:00.000Z",
          },
          {
            id: ThreadId.make("t-2"),
            projectId: ProjectId.make("proj-1"),
            title: "Refactor auth",
            archivedAt: "2026-11-21T10:00:00.000Z",
            createdAt: "2026-11-02T10:00:00.000Z",
          },
        ],
      }),
    ),
  ),
);

it.effect("an empty Scheduled tasks page starts a task from an example, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedScheduledTasksSettings), props);

    yield* play.expect(Locator.text("Start from an example")).toExist();
    yield* play.expect(Locator.text("Every 6 hours")).toExist();
    yield* play.click(
      Locator.inside(
        Locator.attr("data-task-template", "2"),
        HtmlLocator.role("button", { name: "Use template" }),
      ),
    );
    yield* play.expect(HtmlLocator.label("Name")).toHaveValue("Watch flaky tests");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("scheduled tasks create, pause and run", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedScheduledTasksSettings), props);

    yield* play.expect(Locator.text("No scheduled tasks yet")).toExist();
    yield* play.expect(Locator.text("How a run works")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "New task" }));
    yield* play.type(HtmlLocator.label("Name"), "Nightly audit");
    yield* play.type(HtmlLocator.label("Prompt"), "راجع التبعيات");
    yield* play.expect(HtmlLocator.label("Prompt")).toHaveAttribute("dir", "rtl");
    yield* play.type(HtmlLocator.label("Prompt"), "Audit dependencies");
    yield* play.expect(HtmlLocator.label("Prompt")).toHaveAttribute("dir", "ltr");
    // One-time tasks suggest the next local hour.
    const pinned = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-12T09:20:00Z"));
    yield* Effect.acquireUseRelease(
      Effect.sync(() => vi.useFakeTimers({ toFake: ["Date"], now: pinned })),
      () => play.click(Locator.text("Once")),
      () => Effect.sync(() => vi.useRealTimers()),
    );
    yield* play
      .expect(HtmlLocator.label("Run on"))
      .toHaveValue(toDateTimeLocalValue(nextLocalHour(pinned)));
    yield* play.click(Locator.text("Every interval"));
    yield* play.type(HtmlLocator.label("Run every"), "30");
    yield* play.click(Locator.text("Create task"));

    yield* play.expect(Locator.text("Every 30 min", { exact: false })).toExist();
    yield* play.expect(Locator.text("Nightly audit")).toHaveAttribute("dir", "ltr");

    yield* play.click(HtmlLocator.role("switch", { name: "Enable Nightly audit" }));
    yield* play.expect(Locator.text("Paused", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Actions for Nightly audit" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Run now" }));
    yield* play.expect(Locator.text("Succeeded")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "switching back to a scheduled task's project keeps its checkout path, as apps/web (#53892)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(HostedScheduledTasksSettings), {
        ...props,
        projects: [
          ...props.projects,
          { ...props.projects[0]!, id: ProjectId.make("proj-2"), title: "אתר תיעוד" },
        ],
      });
      yield* play.click(HtmlLocator.role("button", { name: "New task" }));
      yield* play.type(HtmlLocator.label("Name"), "Nightly audit");
      yield* play.type(HtmlLocator.label("Prompt"), "Audit dependencies");
      yield* play.click(HtmlLocator.role("combobox", { name: "Workspace" }));
      yield* play.click(HtmlLocator.role("option", { name: "Use a specific checkout" }));
      yield* play.type(HtmlLocator.label("Checkout path"), "/repos/checkout");
      yield* play.click(Locator.text("Create task"));

      yield* play.click(HtmlLocator.role("button", { name: "Actions for Nightly audit" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      yield* play.click(HtmlLocator.role("combobox", { name: "Project" }));
      // A right-to-left project name reads right to left in the picker.
      yield* play.expect(Locator.text("אתר תיעוד")).toHaveAttribute("dir", "rtl");
      yield* play.click(HtmlLocator.role("option", { name: "אתר תיעוד" }));
      yield* play.expect(HtmlLocator.label("Checkout path")).toHaveValue("");
      yield* play.click(HtmlLocator.role("combobox", { name: "Project" }));
      yield* play.click(HtmlLocator.role("option", { name: "codething-mvp" }));
      yield* play.expect(HtmlLocator.label("Checkout path")).toHaveValue("/repos/checkout");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("projects rename, pin and add an action", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedProjectsSettings), projectProps);

    yield* play.change(HtmlLocator.label("Project name"), "Codething");
    yield* play.click(HtmlLocator.role("switch", { name: "Pin project" }));
    yield* play.click(HtmlLocator.role("button", { name: "Add" }));
    yield* play.type(HtmlLocator.label("Name"), "Dev server");
    yield* play.type(HtmlLocator.label("Command"), "bun run dev");
    yield* play.click(Locator.text("Save action"));
    yield* play.expect(Locator.text("bun run dev")).toExist();

    const snapshot = yield* Effect.flatMap(
      SettingsDataApi.SettingsDataApi,
      (api) => api.archiveSnapshot,
    );
    const project = snapshot.projects[0];
    assert.strictEqual(project?.title, "Codething");
    assert.isTrue(project?.pinned);
    assert.deepStrictEqual(
      (yield* projectScripts).map((script) => script.id),
      ["dev-server"],
    );
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("Escape cancels a project rename, as apps/web (#61128)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedProjectsSettings), projectProps);
    const name = HtmlLocator.label("Project name");
    const snapshot = yield* Effect.flatMap(
      SettingsDataApi.SettingsDataApi,
      (api) => api.archiveSnapshot,
    );
    const before = snapshot.projects[0]?.title;

    yield* play.type(name, " renamed");
    yield* play.keydown(name, "Escape");
    yield* play.expect(name).toHaveValue(before ?? "");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("removing a project counts its threads and names them to the server, as apps/web", () => {
  const deletes: Array<SettingsDataApi.DataProjectRemoval> = [];
  const recording = Layer.effect(
    SettingsDataApi.SettingsDataApi,
    Effect.map(SettingsDataApi.SettingsDataApi, (api) => ({
      ...api,
      deleteProject: (project: SettingsDataApi.DataProjectRemoval) =>
        Effect.andThen(
          Effect.sync(() => deletes.push(project)),
          api.deleteProject(project),
        ),
    })),
  ).pipe(Layer.provide(SettingsDataApiFixtures.makeMemory()));
  const listed = memoryShell.threads[0]!;
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedProjectsSettings), projectProps);
    yield* play.click(HtmlLocator.role("button", { name: "Remove project" }));
    yield* play
      .expect(Locator.text('Remove project "codething-mvp" and delete its 1 thread?'))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
    yield* play
      .expect(Locator.text("Add a project from the sidebar to configure it here."))
      .toExist();
    assert.deepStrictEqual(deletes, [
      {
        environmentId: memoryEnvironmentId,
        projectId: ProjectId.make("proj-1"),
        expectedThreadIds: [listed.id, ThreadId.make("side-chat")],
        snapshotSequence: 7,
      },
    ]);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          url: "/settings/threads",
          server: {
            shell: {
              ...memoryShell,
              unlistedThreads: [{ ...listed, id: ThreadId.make("side-chat") }],
              snapshotSequence: 7,
            },
          },
        },
        recording,
      ),
    ),
  );
});

it.effect(
  "projects: the page centers a header over the import row, your projects and the actions, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(HostedProjectsSettings), {
        ...props,
        importEnvironment: { environmentId: memoryEnvironmentId, label: "Build box" },
      });
      yield* play.expect(Locator.text("Choose a project")).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Add project" })).toExist();
      yield* play.expect(Locator.text("Build box")).toExist();
      yield* play
        .expect(HtmlLocator.role("link", { name: "Open" }))
        .toHaveAttribute("href", `/welcome#projects:${memoryEnvironmentId}`);
      yield* play.expect(HtmlLocator.role("region", { name: "Your projects" })).toExist();
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("worktrees: a project's reset clears its override instead of pinning the default", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(WorktreesSettings), projectProps);

    yield* play.expect(HtmlLocator.role("textbox", { name: "Worktree location" })).toBeAbsent();
    yield* play.click(
      HtmlLocator.role("button", { name: "Reset Worktree branch naming to default" }),
    );

    const settings = yield* currentSettings;
    const overrides = settings.projectSettingsOverrides[ProjectId.make("proj-1")] ?? {};
    assert.isFalse(Object.hasOwn(overrides, "branchNamingMode"));
    assert.isTrue(overrides.newWorktreesStartFromOrigin);
    yield* play
      .expect(HtmlLocator.role("button", { name: "Reset Worktree branch naming to default" }))
      .toBeAbsent();
  }).pipe(
    Effect.provide(
      makeTestLayer({
        settings: {
          projectSettingsOverrides: {
            [ProjectId.make("proj-1")]: {
              branchNamingMode: "semantic",
              newWorktreesStartFromOrigin: true,
            },
          },
        },
      }),
    ),
  ),
);

it.effect("all projects edits the environment's default actions", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedProjectsSettings), props);

    yield* play.expect(Locator.text("No actions configured.")).toExist();
    yield* play.expect(Locator.text("Default actions")).toExist();
    yield* play
      .expect(Locator.text("Inherited by every project on this environment unless overridden."))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Add" }));
    yield* play.type(HtmlLocator.label("Name"), "Lint");
    yield* play.type(HtmlLocator.label("Command"), "bun lint");
    yield* play.click(Locator.text("Save action"));
    yield* play.expect(Locator.text("bun lint")).toExist();

    // Delete asks about the saved action, not a name typed since.
    yield* play.click(HtmlLocator.role("button", { name: "Edit Lint" }));
    yield* play.type(HtmlLocator.label("Name"), "Format");
    yield* play.click(HtmlLocator.role("button", { name: "Delete" }));
    yield* play.expect(Locator.text('Delete action "Lint"?')).toExist();

    const defaults = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
      core.serverState.pipe(
        Stream.runHead,
        Effect.map((state) => Option.getOrThrow(state).settings.defaultProjectScripts),
      ),
    );
    assert.deepStrictEqual(
      (yield* defaults).map((script) => script.id),
      ["lint"],
    );
    assert.deepStrictEqual(yield* projectScripts, []);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("an input method's Escape leaves a cleanup age being switched on, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(MaintenanceSettings), props);
    yield* play.click(HtmlLocator.role("switch", { name: "Delete old rotated logs" }));
    const age = HtmlLocator.label("Delete old rotated logs in days");
    yield* play.keydown(age, "Escape", { composing: true });
    yield* play.expectIgnored();
    yield* play.expect(age).toExist();
  }).pipe(Effect.provide(makeTestLayer(undefined, "/settings/maintenance"))),
);

it.effect("maintenance turns on a cleanup rule, runs cleanup and opens diagnostics", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(MaintenanceSettings), props);

    yield* play.expect(Locator.text("Turn on a cleanup rule to use this.")).toExist();
    yield* play.click(HtmlLocator.role("switch", { name: "Delete old rotated logs" }));
    yield* play.expect(Locator.text("Turn on a cleanup rule to use this.")).toExist();
    // A rule being switched on holds its stepped age until focus leaves the row, as apps/web does.
    const age = HtmlLocator.label("Delete old rotated logs in days");
    yield* play.keydown(age, "ArrowUp");
    yield* play.expect(Locator.text("Turn on a cleanup rule to use this.")).toExist();
    yield* play.blur(age);
    yield* play.click(HtmlLocator.role("button", { name: "Delete now" }));
    yield* play.expect(Locator.text("0 removed, 0 kept")).toExist();

    yield* play.click(HtmlLocator.role("switch", { name: "Keep awake while agents work" }));
    yield* play.click(HtmlLocator.role("combobox", { name: "Background activity profile" }));
    yield* play.click(HtmlLocator.role("option", { name: "Advanced" }));
    yield* play.keydown(HtmlLocator.label("Git fetch interval in seconds"), "ArrowUp");
    yield* play.click(HtmlLocator.label("Pause on battery"));
    const settings = yield* currentSettings;
    assert.strictEqual(settings.backgroundActivity.profile, "custom");
    assert.strictEqual(
      Duration.toSeconds(
        settings.backgroundActivity.overrides.automaticGitFetchInterval ?? Duration.zero,
      ),
      35,
    );
    assert.isTrue(settings.backgroundActivity.overrides.pauseWhenOnBattery);
    assert.strictEqual(settings.storageCleanup.logsAfterDays, 9);
    assert.isFalse(settings.keepAwakeWhileAgentsWork);

    yield* play.click(HtmlLocator.role("button", { name: "View diagnostics" }));
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/settings/diagnostics");
  }).pipe(Effect.provide(makeTestLayer(undefined, "/settings/maintenance"))),
);

it.effect("maintenance offers agent feedback, When I ask by default, as apps/web (#59839)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(MaintenanceSettings), props);
    const picker = HtmlLocator.role("combobox", { name: "Agent feedback" });
    yield* play.expect(picker).toHaveText("When I ask");
    yield* play.click(picker);
    yield* play.click(HtmlLocator.role("option", { name: "Off" }));
    assert.strictEqual((yield* currentSettings).agentFeedback.mode, "off");
  }).pipe(Effect.provide(makeTestLayer(undefined, "/settings/maintenance"))),
);

it.effect("the cleanup report counts use the app language's thousands separator", () =>
  Effect.gen(function* () {
    yield* loadLocale("de");
    const play = yield* HtmlPlay.make(underI18n(MaintenanceSettings, "de"), props);
    yield* play.click(
      Locator.inside(Locator.attr("id", "storage-cleanup-last-run"), HtmlLocator.role("button")),
    );
    yield* play.expect(Locator.text("1.234", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      makeTestLayer(
        {
          storageCleanupReport: {
            trigger: "manual",
            startedAt: "2026-12-01T00:00:00.000Z",
            finishedAt: "2026-12-01T00:00:00.000Z",
            entries: [],
            counts: { removed: 0, kept: 0, failed: 0 },
            omittedCount: 1_234,
            bytesFreed: 0,
          },
        },
        "/settings/maintenance",
      ),
    ),
  ),
);

it.effect("Escape discards unsaved edits to a saved retention age", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(MaintenanceSettings), props);
    const age = HtmlLocator.label("Delete old rotated logs in days");
    // The row handles Escape; the test host stops a key at the age field's own handler.
    const row = Locator.make("the age's row", (root) =>
      Locator.all(root, Locator.className("gap-3"))
        .filter((node) => Locator.query(node, age) !== undefined)
        .slice(-1),
    );
    yield* play.click(HtmlLocator.role("switch", { name: "Delete old rotated logs" }));
    yield* play.keydown(age, "ArrowUp");
    yield* play.blur(age);
    yield* play.expect(age).toHaveValue("9");

    yield* play.focus(age);
    for (const edit of ["1", ""]) {
      yield* play.type(age, edit);
      yield* play.keydown(row, "Escape");
      yield* play.expect(age).toHaveValue("9");
      yield* play.expect(age).toBeFocused();
    }
    yield* play.blur(age);
    assert.strictEqual((yield* currentSettings).storageCleanup.logsAfterDays, 9);
  }).pipe(Effect.provide(makeTestLayer(undefined, "/settings/maintenance"))),
);

it.effect("diagnostics shows the resource monitor and folds the live process tree", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(DiagnosticsSettings), props);

    yield* play.expect(Locator.text("Native healthy")).toExist();
    yield* play.expect(Locator.text("Desktop only")).toExist();
    yield* play.expect(Locator.text("rg")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Collapse codex" }));
    yield* play.expect(Locator.text("rg")).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Expand codex" })).toExist();
  }).pipe(Effect.provide(makeTestLayer(undefined, "/settings/diagnostics"))),
);

it.effect(
  "a task that continues a thread picks how its prompt is delivered, and says when its run is queued, as apps/web (#52176)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(HostedScheduledTasksSettings), props);

      // The last run's message still waits behind the thread's turn.
      yield* play.expect(Locator.text("Queued")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Actions for Check in" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      yield* play
        .expect(Locator.text("Waits for the current turn to finish, then starts a new turn."))
        .toExist();
      yield* play.click(HtmlLocator.role("combobox", { name: "Delivery" }));
      yield* play.click(HtmlLocator.role("option", { name: "Steer or start" }));
      yield* play
        .expect(
          Locator.text(
            "Steers the current turn when it can take new input. Otherwise works like Queue, which starts a new turn when the thread is idle.",
          ),
        )
        .toExist();
      yield* play.click(Locator.text("Save task"));

      const saved = yield* Effect.flatMap(SettingsDataApi.SettingsDataApi, (api) =>
        api.scheduledTasks.pipe(Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow)),
      );
      assert.strictEqual(saved.tasks[0]?.sendMode, "auto");
    }).pipe(
      Effect.provide(
        makeTestLayer({
          threads: [
            {
              id: ThreadId.make("thread-release"),
              title: "Release notes",
              projectId: ProjectId.make("proj-1"),
            },
          ],
          scheduledTasks: [
            {
              id: ScheduledTaskId.make("task-1"),
              title: "Check in",
              prompt: "How is it going?",
              enabled: true,
              schedule: { type: "interval", everyMs: 3_600_000 },
              projectId: ProjectId.make("proj-1"),
              threadId: ThreadId.make("thread-release"),
              threadMode: "continue",
              sendMode: "queue",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
              nextRunAt: null,
              lastRunAt: "2026-12-01T01:00:00.000Z",
              lastRunStatus: "succeeded",
              lastRunError: null,
              lastRunQueued: true,
              runCount: 1,
            },
          ],
        }),
      ),
    ),
);

it.effect(
  "webhook tasks save filters and a redacted signing secret, and show delivery detail",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(HostedScheduledTasksSettings), props);

      yield* play.click(HtmlLocator.role("button", { name: "New task" }));
      yield* play.type(HtmlLocator.label("Name"), "Triage PRs");
      yield* play.click(HtmlLocator.label("Destination"));
      yield* play.click(Locator.text("One thread, continuing the conversation"));
      // apps/web's destination combobox: its search finds the thread, and the trigger names it.
      yield* play.click(HtmlLocator.label("Destination thread"));
      yield* play.type(HtmlLocator.label("Search threads"), "rel");
      yield* play.click(Locator.text("Release notes"));
      yield* play
        .expect(HtmlLocator.role("combobox", { name: "Destination thread" }))
        .toHaveText("Release notes");
      yield* play.click(Locator.text("On webhook"));
      yield* play.click(Locator.text("Add filter"));
      yield* play.type(HtmlLocator.label("Filter 1 path"), "headers.x-github-event");
      yield* play.type(HtmlLocator.label("Filter 1 value"), "pull_request");
      yield* play.type(HtmlLocator.label("Coalesce key template, optional"), "{{body.number}}");
      yield* play.click(HtmlLocator.label("Require signature"));
      yield* play.type(HtmlLocator.label("Secret"), "s3cret-value");
      yield* play.click(Locator.text("Create task"));
      yield* play.expect(Locator.text("On webhook", { exact: false })).toExist();

      assert.notInclude(JSON.stringify(play.root.log()), "s3cret-value");
      const saved = yield* Effect.flatMap(SettingsDataApi.SettingsDataApi, (api) =>
        api.scheduledTasks.pipe(Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow)),
      );
      const task = saved.tasks[0];
      assert.strictEqual(task?.threadId, "thread-release");
      assert.isTrue(task?.webhook?.hasSecret);
      assert.deepStrictEqual(
        task?.schedule.type === "webhook" ? task.schedule.filters : undefined,
        [{ path: "headers.x-github-event", op: "equals", value: "pull_request" }],
      );
      assert.strictEqual(
        task?.schedule.type === "webhook" ? task.schedule.dedupe?.coalesceKey : undefined,
        "{{body.number}}",
      );

      yield* play.click(HtmlLocator.role("button", { name: "Actions for Triage PRs" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Deliveries" }));
      yield* play.click(Locator.text("POST"));
      yield* play.expect(Locator.text('{"action":"opened"}')).toExist();
      yield* play.expect(Locator.text("content-type: application/json")).toExist();
    }).pipe(
      Effect.provide(
        makeTestLayer({
          threads: [
            {
              id: ThreadId.make("thread-release"),
              title: "Release notes",
              projectId: ProjectId.make("proj-1"),
            },
          ],
        }),
      ),
    ),
);

it.effect(
  "a server without thread modes offers no destination mode, so a task starts a new thread each run, as apps/web (#53306)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(HostedScheduledTasksSettings), props);
      yield* play.click(HtmlLocator.role("button", { name: "New task" }));
      yield* play
        .expect(Locator.text("Each run starts a new thread with the workspace and model below."))
        .toExist();
      yield* play.expect(HtmlLocator.label("Destination")).toBeAbsent();
      yield* play.expect(HtmlLocator.label("Destination thread")).toBeAbsent();
    }).pipe(Effect.provide(makeTestLayer({ scheduledTaskThreadModes: false }))),
);

it.effect("project icon picker keeps a picked icon in view and won't save a pasted non-emoji", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedProjectsSettings), projectProps);

    yield* play.click(HtmlLocator.role("button", { name: "Choose a project icon" }));
    yield* play.type(HtmlLocator.label("Search Lucide icons"), "data");
    yield* play.click(HtmlLocator.label("Database"));
    yield* play.type(HtmlLocator.label("Search Lucide icons"), "");
    yield* play.expect(HtmlLocator.label("Database")).toHaveAttribute("aria-pressed", "true");

    yield* play.click(HtmlLocator.role("button", { name: "Emoji" }));
    yield* play.type(HtmlLocator.label("Custom emoji"), "abc");
    yield* play.expect(HtmlLocator.label("Custom emoji")).toHaveAttribute("aria-invalid", "true");
    yield* play
      .expect(HtmlLocator.role("button", { name: "Save icon" }))
      .toHaveAttribute("disabled");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("emptying the custom emoji box keeps the picked emoji, as apps/web (#56193)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedProjectsSettings), projectProps);

    yield* play.click(HtmlLocator.role("button", { name: "Choose a project icon" }));
    yield* play.click(HtmlLocator.role("button", { name: "Emoji" }));
    yield* play.click(HtmlLocator.label("Rocket"));
    yield* play.type(HtmlLocator.label("Custom emoji"), "🦊");
    yield* play.type(HtmlLocator.label("Custom emoji"), "");
    yield* play.expect(HtmlLocator.label("Rocket")).toHaveAttribute("aria-pressed", "true");
    yield* play.expect(HtmlLocator.role("button", { name: "Save icon" })).toBeDisabled(false);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("project icon, t3.json import, action shortcut and worktree layout approval", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(HostedProjectsSettings), projectProps);

    yield* play.click(HtmlLocator.role("button", { name: "Choose a project icon" }));
    yield* play.type(HtmlLocator.label("Search Lucide icons"), "data");
    yield* play.click(HtmlLocator.label("Database"));
    yield* play.click(HtmlLocator.label("Violet"));
    yield* play.click(Locator.text("Save icon"));

    yield* play.click(HtmlLocator.role("button", { name: /Import scripts/ }));
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Install/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Add" }));
    yield* play.type(HtmlLocator.label("Name"), "Dev");
    yield* play.type(HtmlLocator.label("Command"), "bun run dev");
    yield* play.keydown(HtmlLocator.label("Keybinding"), "d", { meta: true, shift: true });
    yield* play.click(Locator.text("Save action"));

    yield* play.click(HtmlLocator.role("button", { name: "Approve the create command" }));
    yield* play.expect(Locator.text("Approved")).toExist();

    const api = yield* SettingsDataApi.SettingsDataApi;
    const project = (yield* api.archiveSnapshot).projects[0];
    assert.deepStrictEqual(project?.projectIcon, {
      kind: "lucide",
      name: "database",
      color: "violet",
    });
    assert.deepStrictEqual(
      (yield* projectScripts).map((script) => [script.id, script.runOnWorktreeCreate]),
      [
        ["install", true],
        ["dev", false],
      ],
    );
    const keybindings = yield* api.keybindings.pipe(
      Stream.take(1),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    assert.deepStrictEqual(keybindings, [{ command: "script.dev.run", key: "mod+shift+d" }]);
  }).pipe(
    Effect.provide(
      makeTestLayer({
        layoutCommands: [{ kind: "create", command: "./scripts/new-worktree.sh", approved: false }],
      }),
    ),
  ),
);

it.effect("a project's own worktree cleanup rules leave the environment's alone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(WorktreesSettings), projectProps);

    yield* play.click(HtmlLocator.role("combobox", { name: "Automatic worktree cleanup" }));
    yield* play.click(HtmlLocator.role("option", { name: "Custom" }));
    yield* play.click(HtmlLocator.role("switch", { name: "Delete merged worktrees" }));
    yield* play.expect(Locator.text("Use these rules for this project.")).toExist();

    const settings = yield* currentSettings;
    const own = settings.projectSettingsOverrides[ProjectId.make("proj-1")]?.worktreeCleanup;
    assert.strictEqual(own?.mode, "custom");
    assert.strictEqual(
      own?.mode === "custom" ? own.rules.worktreeOnMerge : undefined,
      !settings.storageCleanup.worktreeOnMerge,
    );
  }).pipe(Effect.provide(makeTestLayer())),
);
