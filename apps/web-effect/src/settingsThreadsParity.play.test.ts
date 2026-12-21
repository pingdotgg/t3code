import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Router } from "effect/ui";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import {
  draftToUpsert,
  newTaskDraft,
  type TaskDraft,
} from "./components/settings/DataScheduledTasks.ts";
import {
  adoptSnoozeRows,
  EMPTY_SNOOZE_ROWS,
  reconcileSnoozeRows,
} from "./components/settings/DataSnoozeEditor.ts";
import type { SettingsSectionProps } from "./components/settings/SettingsSectionProps.ts";
import { ThreadsSettings } from "./components/settings/ThreadsSettings.ts";
import * as SettingsDataApi from "./services/SettingsDataApi.ts";
import * as SettingsDataApiFixtures from "./services/SettingsDataApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { underI18n } from "./i18n/I18n.test-fixtures.ts";

const project = {
  id: ProjectId.make("proj-1"),
  environmentId: memoryEnvironmentId,
  title: "codething-mvp",
  workspaceRoot: "/workspace/codething-mvp",
  defaultProvider: ProviderInstanceId.make("codex"),
  defaultModel: "gpt-5.5",
};

const props: SettingsSectionProps = {
  serverSummary: { cwd: "/workspace", environmentId: memoryEnvironmentId, providers: [] },
  environmentId: null,
  projects: [project],
};

const testLayer = () =>
  LayersFixtures.makeTestWith({ url: "/settings/threads" }, SettingsDataApiFixtures.makeMemory());

const currentSettings = Effect.flatMap(SettingsDataApi.SettingsDataApi, (api) =>
  api.settings.pipe(Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow)),
);

const days = HtmlLocator.label("Days of inactivity before auto-settle");

it.effect("threads: auto-settle days out of range revert instead of clamping", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(ThreadsSettings), props);

    yield* play.change(days, "0");
    yield* play.expect(days).toHaveValue("7");
    yield* play.change(days, "2.5");
    yield* play.expect(days).toHaveValue("7");
    assert.strictEqual((yield* currentSettings).sidebarAutoSettleAfterDays, 7);

    yield* play.change(days, "12");
    assert.strictEqual((yield* currentSettings).sidebarAutoSettleAfterDays, 12);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("threads: Suggest next prompt is on by default, saves and resets, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(ThreadsSettings), props);
    const toggle = HtmlLocator.role("switch", { name: "Suggest next prompt" });
    yield* play.expect(toggle).toHaveAttribute("aria-checked", "true");
    yield* play.click(toggle);
    assert.isFalse((yield* currentSettings).promptSuggestionsEnabled);
    yield* play.click(HtmlLocator.label("Reset suggest next prompt to default"));
    assert.isTrue((yield* currentSettings).promptSuggestionsEnabled);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("threads: Add option stays focusable but inert at the snooze option limit", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(ThreadsSettings), props);
    const add = HtmlLocator.role("button", { name: "Add option" });

    for (let added = 0; added < 3; added++) yield* play.click(add);
    yield* play.expect(add).toHaveAttribute("aria-disabled", "true");
    yield* play.expect(Locator.text("Up to 8 options")).toExist();
    yield* play.click(add);
    yield* play.expectIgnored();
    assert.strictEqual((yield* currentSettings).snoozePresets.length, 8);
  }).pipe(Effect.provide(testLayer())),
);

it("scheduled tasks: a new task starts on the model every client picks (#61425)", () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  const source = {
    environmentId: memoryEnvironmentId,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: claude, model: "claude-environment" },
    },
    providers: [
      {
        instanceId: claude,
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [{ slug: "claude-environment", name: "Environment", isCustom: false }],
      },
    ],
  } as unknown as SettingsDataApi.DataScheduledTaskModelSource;
  const pick = (draft: TaskDraft) => [draft.modelInstanceId, draft.model];
  // The project's default names a provider that cannot run here, so the environment's wins.
  assert.deepStrictEqual(pick(newTaskDraft(project, source)), [claude, "claude-environment"]);
  assert.deepStrictEqual(pick(newTaskDraft(undefined, source)), [claude, "claude-environment"]);
  // Another environment's project keeps its own default until its settings are read.
  const elsewhere = { ...project, environmentId: EnvironmentId.make("elsewhere") };
  assert.deepStrictEqual(pick(newTaskDraft(elsewhere, source)), [
    project.defaultProvider,
    project.defaultModel,
  ]);
});

it("scheduled tasks: a new task runs on weekdays and names what is missing as apps/web does", () => {
  const draft = newTaskDraft(project);
  assert.deepStrictEqual(draft.weekdays, [1, 2, 3, 4, 5]);
  assert.strictEqual(draft.intervalMinutes, "15");

  const incomplete = draftToUpsert(draft, false);
  assert.deepStrictEqual("problems" in incomplete ? incomplete.problems : [], [
    {
      title: "Scheduled task is incomplete",
      description: "Add a title, prompt, project, and model.",
    },
  ]);

  // No day picked runs every day.
  const everyDay = draftToUpsert(
    { ...draft, title: "Triage", prompt: "Look at new issues", weekdays: [] },
    false,
  );
  assert.deepStrictEqual("input" in everyDay ? everyDay.input.schedule : null, {
    type: "fixed_time",
    timeOfDay: "09:00",
  });

  // The gate script goes only to an environment that saves it; a blank one clears it.
  const gated = {
    ...draft,
    title: "Triage",
    prompt: "Look at new issues",
    gateScript: " test -f x ",
  };
  const offered = draftToUpsert(gated, false, undefined, true);
  assert.strictEqual("input" in offered ? offered.input.gateScript : undefined, "test -f x");
  const older = draftToUpsert(gated, false);
  assert.isFalse("input" in older && "gateScript" in older.input);
  const cleared = draftToUpsert({ ...gated, gateScript: "  " }, false, undefined, true);
  assert.isNull("input" in cleared ? cleared.input.gateScript : undefined);
});

it("scheduled tasks: renaming a webhook task leaves its stored dedupe settings alone, as apps/web", () => {
  const saved = {
    replayKey: "{{headers.delivery-id}}",
    coalesceKey: "{{body.id}}",
    coalesceWindowSeconds: "120",
  };
  const draft = {
    ...newTaskDraft(project),
    title: "Triage",
    prompt: "Look at new issues",
    scheduleMode: "webhook" as const,
    ...saved,
    savedReplayKey: saved.replayKey,
    savedCoalesceKey: saved.coalesceKey,
    savedCoalesceWindowSeconds: saved.coalesceWindowSeconds,
  };
  const schedule = (edited: typeof draft) => {
    const result = draftToUpsert(edited, false);
    return "input" in result ? result.input.schedule : null;
  };
  assert.isFalse("dedupe" in (schedule({ ...draft, title: "Renamed" }) ?? {}));
  assert.deepStrictEqual(schedule({ ...draft, coalesceWindowSeconds: "240" }), {
    type: "webhook",
    signature: null,
    maxDeliveryAgeMinutes: null,
    dedupe: {
      replayKey: saved.replayKey,
      coalesceKey: saved.coalesceKey,
      coalesceWindowSeconds: 240,
    },
  });
  const cleared = schedule({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" });
  assert.deepStrictEqual(cleared?.type === "webhook" ? cleared.dedupe : undefined, {});
});

it("scheduled tasks: untouched legacy filter paths survive other edits but are rejected when sent, as apps/web (#61565)", () => {
  const legacy = [{ id: "f1", path: "body.action.", op: "exists" as const, value: "" }];
  const draft: TaskDraft = {
    ...newTaskDraft(project),
    title: "Triage",
    prompt: "Look at new issues",
    scheduleMode: "webhook",
    savedScheduleType: "webhook",
    filters: legacy,
    savedFilters: legacy,
  };
  const save = (edited: TaskDraft, live?: "webhook" | "interval") =>
    draftToUpsert(edited, false, undefined, false, false, live);
  const renamed = save({ ...draft, title: "Renamed" });
  assert.isTrue("input" in renamed);
  assert.isFalse("input" in renamed && "filters" in renamed.input.schedule);
  assert.isTrue("problems" in save({ ...draft, title: "Renamed" }, "interval"));
  assert.isTrue(
    "problems" in
      save({
        ...draft,
        filters: [...legacy, { id: "f2", path: "body.repo", op: "exists", value: "" }],
      }),
  );
  const cleared = save({ ...draft, filters: [] });
  assert.deepStrictEqual(
    "input" in cleared && cleared.input.schedule.type === "webhook"
      ? cleared.input.schedule.filters
      : null,
    [],
  );
});

it("scheduled tasks: after another client changes the schedule type, a webhook save sends its filters and dedupe whole, as apps/web", () => {
  const draft: TaskDraft = {
    ...newTaskDraft(project),
    title: "Triage",
    prompt: "Look at new issues",
    scheduleMode: "webhook",
    savedScheduleType: "webhook",
  };
  const schedule = (live: "webhook" | "interval" | undefined, opened = draft) => {
    const result = draftToUpsert(opened, false, undefined, false, false, live);
    return "input" in result ? result.input.schedule : null;
  };
  // Still the webhook the form opened on: the server keeps what was left untouched.
  const kept = schedule("webhook");
  assert.isFalse("dedupe" in (kept ?? {}) || "filters" in (kept ?? {}));
  // Now an interval elsewhere: nothing stored is the form's, so the blanks are sent too.
  const changed = schedule("interval");
  assert.deepStrictEqual(changed?.type === "webhook" ? changed.dedupe : undefined, {});
  assert.deepStrictEqual(changed?.type === "webhook" ? changed.filters : undefined, []);
  // Switched to a webhook in this form over a stored interval, the same.
  const switched = schedule("interval", { ...draft, savedScheduleType: "interval" });
  assert.deepStrictEqual(switched?.type === "webhook" ? switched.filters : undefined, []);
});

it.effect(
  "threads: a model picker offers setup for a signed-out provider and opens its settings, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(ThreadsSettings), props);
      const inRow = (id: string, name: string) =>
        Locator.inside(Locator.attr("id", id), HtmlLocator.role("button", { name }));

      // A provider that can't generate text gets no tab on the text generation picker.
      yield* play.click(inRow("text-generation-model", "Text generation model"));
      yield* play.expect(HtmlLocator.role("button", { name: "Codex" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "OpenCode" })).toBeAbsent();
      yield* play.keydown(HtmlLocator.label("Search models"), "Escape");

      yield* play.click(inRow("default-model", "GPT-5.5"));
      yield* play.click(HtmlLocator.role("button", { name: "OpenCode" }));
      yield* play.expect(Locator.text("Open provider setup to sign in.")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Open provider setup" }));
      yield* play.expect(HtmlLocator.label("Search models")).toBeAbsent();
      assert.strictEqual(
        (yield* Router.Router).location().url,
        `/settings/providers?environmentId=${memoryEnvironmentId}&instanceId=opencode`,
      );
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/settings/threads" },
          SettingsDataApiFixtures.makeMemory({
            providerSetups: [
              {
                environmentId: memoryEnvironmentId,
                provider: ProviderInstanceId.make("opencode"),
                providerLabel: "OpenCode",
                driver: "opencode",
                statusMessage: "Open provider setup to sign in.",
                supportsTextGeneration: false,
              },
            ],
          }),
        ),
      ),
    ),
);

it("snooze options keep their row keys when another tab changes a different option, as apps/web", () => {
  const now = new Date("2026-12-10T09:00:00Z");
  const one = { kind: "after", minutes: 60 } as const;
  const two = { kind: "after", minutes: 120 } as const;
  const rows = adoptSnoozeRows(EMPTY_SNOOZE_ROWS, [one, two], now);
  const three = { kind: "after", minutes: 180 } as const;
  const next = reconcileSnoozeRows(rows, [one, three], now);
  const keyOf = (state: typeof rows, minutes: number) =>
    state.keys[
      state.presets.findIndex((preset) => "minutes" in preset && preset.minutes === minutes)
    ];
  assert.strictEqual(keyOf(next, 60), keyOf(rows, 60));
  assert.notInclude(rows.keys, keyOf(next, 180));
});
