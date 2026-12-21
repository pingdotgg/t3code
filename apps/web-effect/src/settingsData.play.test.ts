import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ProjectId, ProviderInstanceId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { nextLocalHour } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import { toDateTimeLocalValue } from "./components/settings/DataScheduledTasks.ts";

import { ScheduledTasksSettings } from "./components/settings/ScheduledTasksSettings.ts";
import { SettingsSectionProps } from "./components/settings/SettingsSectionProps.ts";
import * as SettingsDataApi from "./services/SettingsDataApi.ts";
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

const makeTestLayer = (
  seed?: SettingsDataApiFixtures.SettingsDataMemorySeed,
  url = "/settings/threads",
) => LayersFixtures.makeTestWith({ url }, SettingsDataApiFixtures.makeMemory(seed));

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
