import { ProjectId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { GitCommandError } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import { CODEX_ENCODED, provider } from "../testkit/fixtures/ServerData.ts";
import {
  DEFAULT_CAPABILITIES,
  makePlayApp,
  PlayServers,
  type PlayHost,
} from "../testkit/PlayApp.ts";

const releaseNotes = thread({ id: "thread-release", projectId: "proj-1", title: "Release notes" });

const tasksApp = (
  primary: Omit<PlayHost, "environmentId"> = {},
  url = "/settings/scheduled-tasks",
) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: { shell: { threads: [releaseNotes] }, ...primary },
    }),
    TestGlobalEvents.layer,
  );
const encodeLog = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const page = Locator.attr("data-slot", "dialog-popup");
const inPage = (locator: Locator.Locator) => Locator.inside(page, locator);

it.effect("scheduled tasks start from an example, then create, pause and run", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const server = (yield* PlayServers).primary;

    yield* play.expect(Locator.text("No scheduled tasks yet", { exact: false })).toExist();
    yield* play.click(
      Locator.inside(
        Locator.attr("data-task-template", "2"),
        HtmlLocator.role("button", { name: "Use template" }),
      ),
    );
    yield* play.expect(HtmlLocator.label("Name")).toHaveValue("Watch flaky tests");
    yield* play.type(HtmlLocator.label("Name"), "Nightly audit");
    yield* play.type(HtmlLocator.label("Prompt"), "Audit dependencies");
    yield* play.click(Locator.text("Every interval", { exact: false }));
    yield* play.type(HtmlLocator.label("Run every"), "30");
    yield* play.click(Locator.text("Create task", { exact: false }));

    yield* play.expect(Locator.text("Every 30 min", { exact: false })).toExist();
    const [created] = server.scheduledTasks.current();
    assert.deepStrictEqual(created?.schedule, { type: "interval", everyMs: 1_800_000 });

    yield* play.click(HtmlLocator.role("switch", { name: "Enable Nightly audit" }));
    yield* play.expect(Locator.text("Paused", { exact: false })).toExist();
    assert.strictEqual(server.scheduledTasks.current()[0]?.enabled, false);
    yield* play.click(HtmlLocator.role("button", { name: "Actions for Nightly audit" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Run now" }));
    yield* play.expect(Locator.text("Succeeded", { exact: false })).toExist();
  }).pipe(Effect.provide(tasksApp())),
);

it.effect(
  "a new worktree task waits out a failed ref lookup and starts from the project's default branch, as apps/web (#69574)",
  () => {
    let failures = 1;
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      yield* play.click(inPage(HtmlLocator.role("button", { name: "New task" })));
      yield* play.type(HtmlLocator.label("Name"), "Nightly audit");
      yield* play.type(HtmlLocator.label("Prompt"), "Audit dependencies");
      // The lookup failed, so the base is unknown and saving would pick `main`.
      yield* play.expect(HtmlLocator.role("button", { name: "Create task" })).toBeDisabled();

      yield* TestClock.adjust("5 seconds");
      yield* play.expect(HtmlLocator.role("button", { name: "Create task" })).toBeEnabled();
      yield* play.click(HtmlLocator.role("button", { name: "Create task" }));
      yield* play.expect(Locator.text("Nightly audit", { exact: false })).toExist();
      assert.deepStrictEqual(server.scheduledTasks.current()[0]?.workspaceStrategy, {
        type: "worktree",
        baseRef: "master",
        startFromOrigin: true,
      });
    }).pipe(
      Effect.provide(
        tasksApp({
          answers: {
            [WS_METHODS.vcsListRefs]: (input) => {
              if (failures > 0) {
                failures -= 1;
                return Effect.fail(
                  new GitCommandError({
                    operation: "listRefs",
                    command: "git for-each-ref",
                    cwd: input.cwd,
                    detail: "Git is busy.",
                  }),
                );
              }
              return {
                isRepo: true,
                hasPrimaryRemote: true,
                refs: [
                  { name: "master", current: true, isDefault: true, worktreePath: null },
                  { name: "main", current: false, isDefault: false, worktreePath: null },
                ],
                nextCursor: null,
                totalCount: 2,
              };
            },
          },
        }),
      ),
    );
  },
);

it.effect(
  "the gate script example is a Windows command on a Windows server, as apps/web (#67582)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(inPage(HtmlLocator.role("button", { name: "New task" })));
      yield* play
        .expect(Locator.text("Runs before each scheduled run", { exact: false }))
        .toExist();
      yield* play
        .expect(Locator.attr("placeholder", "git status --porcelain | findstr ."))
        .toExist();
    }).pipe(
      Effect.provide(
        tasksApp({
          transport: (host) => {
            host.descriptor = { ...host.descriptor, platform: { os: "windows", arch: "x64" } };
          },
        }),
      ),
    ),
);

it.effect(
  "switching back to a scheduled task's project keeps its checkout path, as apps/web (#53892)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(inPage(HtmlLocator.role("button", { name: "New task" })));
      yield* play.type(HtmlLocator.label("Name"), "Nightly audit");
      yield* play.type(HtmlLocator.label("Prompt"), "Audit dependencies");
      yield* play.click(HtmlLocator.role("combobox", { name: "Workspace" }));
      yield* play.click(HtmlLocator.role("option", { name: "Use a specific checkout" }));
      yield* play.type(HtmlLocator.label("Checkout path"), "/repos/checkout");
      yield* play.click(Locator.text("Create task", { exact: false }));

      yield* play.click(HtmlLocator.role("button", { name: "Actions for Nightly audit" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      yield* play.click(HtmlLocator.role("combobox", { name: "Project" }));
      yield* play.click(HtmlLocator.role("option", { name: "Docs site" }));
      yield* play.expect(HtmlLocator.label("Checkout path")).toHaveValue("");
      yield* play.click(HtmlLocator.role("combobox", { name: "Project" }));
      yield* play.click(HtmlLocator.role("option", { name: "codething-mvp" }));
      yield* play.expect(HtmlLocator.label("Checkout path")).toHaveValue("/repos/checkout");
    }).pipe(
      Effect.provide(
        tasksApp({
          shell: {
            projects: [
              project({ id: "proj-1" }),
              project({ id: "proj-2", title: "Docs site", workspaceRoot: "/workspace/docs" }),
            ],
            threads: [releaseNotes],
          },
        }),
      ),
    ),
);

it.effect(
  "a task that continues a thread picks how its prompt is delivered, and says when its run is queued, as apps/web (#52176)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;

      // The last run's message still waits behind the thread's turn.
      yield* play.expect(Locator.text("Queued", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Actions for Check in" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      yield* play
        .expect(
          Locator.text("Waits for the current turn to finish, then starts a new turn.", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("combobox", { name: "Delivery" }));
      yield* play.click(HtmlLocator.role("option", { name: "Steer or start" }));
      yield* play.click(Locator.text("Save task", { exact: false }));
      yield* play.expect(Locator.text("Save task", { exact: false })).toBeAbsent();
      assert.strictEqual(server.scheduledTasks.current()[0]?.sendMode, "auto");
    }).pipe(
      Effect.provide(
        tasksApp({
          scheduledTasks: {
            tasks: [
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
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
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
          },
        }),
      ),
    ),
);

it.effect(
  "webhook tasks save filters and a signing secret the page never keeps, and show a delivery's detail",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;

      yield* play.click(inPage(HtmlLocator.role("button", { name: "New task" })));
      yield* play.type(HtmlLocator.label("Name"), "Triage PRs");
      yield* play.type(HtmlLocator.label("Prompt"), "Triage {{body.number}}");
      yield* play.click(HtmlLocator.label("Destination"));
      yield* play.click(Locator.text("One thread, continuing the conversation", { exact: false }));
      // apps/web's destination combobox: its search finds the thread, and the trigger names it.
      yield* play.click(HtmlLocator.label("Destination thread"));
      const picker = Locator.attr("data-slot", "combobox-popup");
      yield* play.type(Locator.inside(picker, HtmlLocator.label("Search threads")), "rel");
      yield* play.click(Locator.inside(picker, Locator.text("Release notes", { exact: false })));
      yield* play
        .expect(HtmlLocator.role("combobox", { name: "Destination thread" }))
        .toHaveText("Release notes");
      yield* play.click(Locator.text("On webhook", { exact: false }));
      yield* play.click(Locator.text("Add filter", { exact: false }));
      yield* play.type(HtmlLocator.label("Filter 1 path"), "headers.x-github-event");
      yield* play.type(HtmlLocator.label("Filter 1 value"), "pull_request");
      yield* play.type(HtmlLocator.label("Coalesce key template, optional"), "{{body.number}}");
      yield* play.click(HtmlLocator.label("Require signature"));
      yield* play.type(HtmlLocator.label("Secret"), "s3cret-value");
      yield* play.click(Locator.text("Create task", { exact: false }));
      yield* play.expect(Locator.text("On webhook", { exact: false })).toExist();

      assert.notInclude(encodeLog(play.root.log()), "s3cret-value");
      const [task] = server.scheduledTasks.current();
      assert.strictEqual(task?.threadId, "thread-release");
      assert.isTrue(task?.webhook?.hasSecret);
      assert.deepStrictEqual(task?.schedule.type === "webhook" ? task.schedule.filters : [], [
        { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      ]);
      assert.strictEqual(
        task?.schedule.type === "webhook" ? task.schedule.dedupe?.coalesceKey : undefined,
        "{{body.number}}",
      );

      yield* server.scheduledTasks.receiveWebhook(task!.id, '{"action":"opened"}');
      yield* play.click(HtmlLocator.role("button", { name: "Actions for Triage PRs" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Deliveries" }));
      yield* play.click(Locator.text("POST", { exact: false }));
      yield* play.expect(Locator.text('{"action":"opened"}', { exact: false })).toExist();
      yield* play
        .expect(Locator.text("content-type: application/json", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(tasksApp())),
);

it.effect(
  "a server without thread modes offers no destination mode, so a task starts a new thread each run, as apps/web (#53306)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(inPage(HtmlLocator.role("button", { name: "New task" })));
      yield* play
        .expect(
          Locator.text("Each run starts a new thread with the workspace and model below.", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.expect(HtmlLocator.label("Destination")).toBeAbsent();
      yield* play.expect(HtmlLocator.label("Destination thread")).toBeAbsent();
    }).pipe(
      Effect.provide(
        tasksApp({ capabilities: { ...DEFAULT_CAPABILITIES, scheduledTaskThreadModes: false } }),
      ),
    ),
);

it.effect("closing a linked task's editor focuses its task in Settings, as apps/web (#64073)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Save task", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    yield* play.expect(Locator.text("Save task", { exact: false })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Actions for Check in" })).toBeFocused();
    // The link's `?taskId=` goes with the editor, so a reload or Back does not reopen it.
    assert.strictEqual((yield* Router.Router).location().url, "/settings/scheduled-tasks");
  }).pipe(
    Effect.provide(
      tasksApp(
        {
          scheduledTasks: {
            tasks: [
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
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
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
          },
        },
        "/settings/scheduled-tasks?taskId=task-1",
      ),
    ),
  ),
);

const codexWithModels = provider({
  ...CODEX_ENCODED,
  models: [
    { slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
    { slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null },
  ],
});

it.effect(
  "a task's model picker leaves out hidden models, but still names the task's own (#64643)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const trigger = HtmlLocator.role("button", { name: "Model: GPT-5.4" });
      yield* play.expect(trigger).toExist();
      yield* play.click(trigger);
      yield* play.expect(HtmlLocator.role("option", { name: "GPT-5, Codex" })).toExist();
      yield* play.expect(HtmlLocator.role("option", { name: "GPT-5.4, Codex" })).toExist();
      yield* play.expect(HtmlLocator.role("option", { name: "GPT-5.5, Codex" })).toHaveCount(0);
    }).pipe(
      Effect.provide(
        tasksApp(
          {
            serverConfig: {
              providers: [codexWithModels],
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                providerModelPreferences: {
                  [ProviderInstanceId.make("codex")]: {
                    hiddenModels: ["gpt-5.4", "gpt-5.5"],
                    modelOrder: [],
                  },
                },
              },
            },
            scheduledTasks: {
              tasks: [
                {
                  id: ScheduledTaskId.make("task-1"),
                  title: "Nightly audit",
                  prompt: "Audit dependencies",
                  enabled: true,
                  schedule: { type: "interval", everyMs: 3_600_000 },
                  projectId: ProjectId.make("proj-1"),
                  threadId: null,
                  threadMode: "new_thread",
                  sendMode: "queue",
                  workspaceStrategy: { type: "root" },
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: "2026-12-01T00:00:00.000Z",
                  updatedAt: "2026-12-01T00:00:00.000Z",
                  nextRunAt: null,
                  lastRunAt: null,
                  lastRunStatus: "never",
                  lastRunError: null,
                  lastRunQueued: false,
                  runCount: 0,
                },
              ],
            },
          },
          "/settings/scheduled-tasks?taskId=task-1",
        ),
      ),
    ),
);

it.effect("a task bound to a thread shows the thread's model in its picker, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("button", { name: "Model: GPT-5.5" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Model: GPT-5" })).toHaveCount(0);
  }).pipe(
    Effect.provide(
      tasksApp(
        {
          shell: {
            threads: [
              thread({
                id: "thread-release",
                projectId: "proj-1",
                title: "Release notes",
                modelSelection: { instanceId: "codex", model: "gpt-5.5" },
              }),
            ],
          },
          serverConfig: { providers: [codexWithModels] },
          scheduledTasks: {
            tasks: [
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
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
                nextRunAt: null,
                lastRunAt: null,
                lastRunStatus: "never",
                lastRunError: null,
                lastRunQueued: false,
                runCount: 0,
              },
            ],
          },
        },
        "/settings/scheduled-tasks?taskId=task-1",
      ),
    ),
  ),
);

const checkIn = {
  id: ScheduledTaskId.make("task-1"),
  title: "Check in",
  prompt: "How is it going?",
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  projectId: ProjectId.make("proj-1"),
  threadId: null,
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
} satisfies ScheduledTask;

it.effect(
  "a task saved with an interval under a minute shows and edits the minute it runs at, as apps/web (#68165)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Every 1 min", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Actions for Check in" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      yield* play.expect(HtmlLocator.label("Run every")).toHaveValue("1");
    }).pipe(
      Effect.provide(
        tasksApp({
          scheduledTasks: {
            tasks: [{ ...checkIn, schedule: { type: "interval", everyMs: 30_000 } }],
          },
        }),
      ),
    ),
);

it.effect(
  "an open task form keeps changes another client saved, and its own edits, as apps/web (#67800)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      yield* play.click(HtmlLocator.role("button", { name: "Actions for Check in" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      yield* play.type(HtmlLocator.label("Name"), "New title");

      const live = {
        ...checkIn,
        prompt: "Prompt from another client",
        enabled: false,
        sendMode: "auto",
        schedule: { type: "interval", everyMs: 7_200_000 },
      } satisfies ScheduledTask;
      server.scheduledTasks.saveElsewhere(live);
      yield* play.expect(HtmlLocator.label("Prompt")).toHaveValue("Prompt from another client");
      // Any task's run sends the whole list again.
      server.scheduledTasks.saveElsewhere({ ...live });
      yield* play.expect(HtmlLocator.label("Name")).toHaveValue("New title");
      yield* play.click(Locator.text("Save task", { exact: false }));
      yield* play.expect(Locator.text("Save task", { exact: false })).toBeAbsent();

      const [saved] = server.scheduledTasks.current();
      assert.deepStrictEqual(
        {
          title: saved?.title,
          prompt: saved?.prompt,
          enabled: saved?.enabled,
          sendMode: saved?.sendMode,
          schedule: saved?.schedule,
        },
        {
          title: "New title",
          prompt: live.prompt,
          enabled: false,
          sendMode: "auto",
          schedule: live.schedule,
        },
      );
    }).pipe(Effect.provide(tasksApp({ scheduledTasks: { tasks: [checkIn] } }))),
);

it.effect(
  "an open task form keeps its opening name typed again after another client renamed the task, as apps/web (#70331)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      yield* play.click(HtmlLocator.role("button", { name: "Actions for Check in" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      yield* play.type(HtmlLocator.label("Name"), "Team summary");
      const live = { ...checkIn, title: "Morning report" } satisfies ScheduledTask;
      server.scheduledTasks.saveElsewhere(live);
      yield* play.type(HtmlLocator.label("Name"), "Check in");
      // Any task's run sends the whole list again.
      server.scheduledTasks.saveElsewhere({ ...live });
      yield* play.expect(HtmlLocator.label("Name")).toHaveValue("Check in");
      yield* play.click(Locator.text("Save task", { exact: false }));
      yield* play.expect(Locator.text("Save task", { exact: false })).toBeAbsent();
      assert.strictEqual(server.scheduledTasks.current()[0]?.title, "Check in");
    }).pipe(Effect.provide(tasksApp({ scheduledTasks: { tasks: [checkIn] } }))),
);

const daily = {
  ...checkIn,
  schedule: { type: "fixed_time", timeOfDay: "09:00" },
} satisfies ScheduledTask;

it.effect(
  "a look at Once no longer undoes a schedule type another client saved, as apps/web (#69495)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      yield* play.click(HtmlLocator.role("button", { name: "Actions for Check in" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      yield* play.click(HtmlLocator.role("button", { name: "Once" }));
      yield* play.click(HtmlLocator.role("button", { name: "At a time" }));

      const schedule = { type: "interval", everyMs: 7_200_000 } as const;
      server.scheduledTasks.saveElsewhere({ ...daily, schedule });
      yield* play.type(HtmlLocator.label("Name"), "New title");
      yield* play.click(Locator.text("Save task", { exact: false }));
      yield* play.expect(Locator.text("Save task", { exact: false })).toBeAbsent();

      const [saved] = server.scheduledTasks.current();
      assert.deepStrictEqual(
        { title: saved?.title, schedule: saved?.schedule },
        {
          title: "New title",
          schedule,
        },
      );
    }).pipe(Effect.provide(tasksApp({ scheduledTasks: { tasks: [daily] } }))),
);
