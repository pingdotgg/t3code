import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { scopeProjectKey } from "../src/components/settings/CoreScopeSentence.ts";
import type { ProjectItem } from "../src/model.ts";
import { CODEX_ENCODED, codex, provider } from "../testkit/fixtures/ServerData.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const settingsApp = (url: string) => Layer.mergeAll(makePlayApp({ url }), TestGlobalEvents.layer);

it.effect(
  "the Threads page saves its switches, fields, model and snooze options on the server",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.expect(Locator.text("Auto-settle merged threads", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Resume after usage limits" }));
      yield* play
        .expect(HtmlLocator.role("switch", { name: "Resume after usage limits", checked: true }))
        .toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Auto-settle inactive threads" }));
      yield* play
        .expect(Locator.text("Days of inactivity before auto-settle", { exact: false }))
        .toBeAbsent();
      yield* play.change(HtmlLocator.label("Add project base directory"), "~/code");
      yield* play.click(HtmlLocator.role("button", { name: "Remove snooze option 1" }));
      yield* play.click(HtmlLocator.role("button", { name: "Reset snooze options to default" }));

      const settings = host.serverConfig.settings;
      assert.isTrue(settings.autoResumeLimitedThreads);
      assert.isNull(settings.sidebarAutoSettleAfterDays);
      assert.strictEqual(settings.addProjectBaseDirectory, "~/code");
      // Saved in the order they next come up, which depends on the time zone.
      assert.sameDeepMembers(
        [...settings.snoozePresets],
        [...DEFAULT_SERVER_SETTINGS.snoozePresets],
      );
    }).pipe(Effect.provide(settingsApp("/settings/threads"))),
);

it.effect("a second quick toggle stays on while the first one's save answers", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const settings = (yield* PlayServers).primary.settings;
    const resume = (checked: boolean) =>
      HtmlLocator.role("switch", { name: "Resume after usage limits", checked });
    const autoSettle = (checked: boolean) =>
      HtmlLocator.role("switch", { name: "Auto-settle inactive threads", checked });
    yield* play.expect(resume(false)).toExist();
    yield* play.expect(autoSettle(true)).toExist();
    settings.holdWrites();
    yield* play.click(resume(false));
    yield* play.click(autoSettle(true));
    for (let write = 0; write < 2; write++) {
      yield* settings.releaseWrite;
      yield* play.expect(resume(true)).toExist();
      yield* play.expect(autoSettle(false)).toExist();
    }
  }).pipe(Effect.provide(settingsApp("/settings/threads"))),
);

const claude = provider({
  instanceId: "claude",
  displayName: "Claude",
  models: [{ slug: "claude-haiku", name: "Claude Haiku", isCustom: false, capabilities: null }],
});
const projectKey = scopeProjectKey({
  environmentId: PRIMARY_ENVIRONMENT_ID,
  id: ProjectId.make("proj-1"),
  workspaceRoot: "/workspace/codething-mvp",
} as ProjectItem);

it.effect("text generation for a project skips a provider the project turned off (#46632)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const picker = HtmlLocator.role("button", { name: /: Claude Haiku$/ });
    yield* play.expect(picker).toExist();
    yield* play.click(picker);
    yield* play.expect(HtmlLocator.role("option", { name: "Claude Haiku, Claude" })).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: /, Codex$/ })).toBeAbsent();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: `/settings/threads?project=${encodeURIComponent(projectKey)}`,
          primary: {
            serverConfig: {
              providers: [codex, claude],
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                textGenerationModelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5",
                },
                projectSettingsOverrides: {
                  [ProjectId.make("proj-1")]: {
                    providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
                  },
                },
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
  "the Threads page reverts out-of-range auto-settle days, resets Suggest next prompt, and stops adding snooze options at the limit",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const days = HtmlLocator.label("Days of inactivity before auto-settle");
      yield* play.change(days, "0");
      yield* play.expect(days).toHaveValue("7");
      yield* play.change(days, "2.5");
      yield* play.expect(days).toHaveValue("7");
      yield* play.change(days, "12");
      assert.strictEqual(host.serverConfig.settings.sidebarAutoSettleAfterDays, 12);

      const suggest = HtmlLocator.role("switch", { name: "Suggest next prompt" });
      yield* play.expect(suggest).toHaveAttribute("aria-checked", "true");
      yield* play.click(suggest);
      assert.isFalse(host.serverConfig.settings.promptSuggestionsEnabled);
      yield* play.click(HtmlLocator.label("Reset suggest next prompt to default"));
      assert.isTrue(host.serverConfig.settings.promptSuggestionsEnabled);

      const add = HtmlLocator.role("button", { name: "Add option" });
      for (let added = 0; added < 3; added++) yield* play.click(add);
      yield* play.expect(add).toHaveAttribute("aria-disabled", "true");
      yield* play.expect(Locator.text("Up to 8 options", { exact: false })).toExist();
      yield* play.click(add);
      yield* play.expectIgnored();
      assert.strictEqual(host.serverConfig.settings.snoozePresets.length, 8);
    }).pipe(Effect.provide(settingsApp("/settings/threads"))),
);

it.effect(
  "a model picker offers setup for a signed-out provider and opens its settings, and the text generation picker leaves it out",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const inRow = (id: string, name: string | RegExp) =>
        Locator.inside(Locator.attr("id", id), HtmlLocator.role("button", { name }));
      yield* play.click(inRow("text-generation-model", /^Text generation model/));
      yield* play.expect(HtmlLocator.role("button", { name: "Codex" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "OpenCode" })).toBeAbsent();
      yield* play.keydown(HtmlLocator.label("Search models"), "Escape");

      yield* play.click(inRow("default-model", /GPT-5/));
      yield* play.click(HtmlLocator.role("button", { name: "OpenCode" }));
      yield* play.expect(Locator.text("sign in", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Open provider setup" }));
      yield* play.expect(HtmlLocator.label("Search models")).toBeAbsent();
      assert.strictEqual(
        router.location().url,
        `/settings/providers?environmentId=${PRIMARY_ENVIRONMENT_ID}&instanceId=opencode&machine=${PRIMARY_ENVIRONMENT_ID}`,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/threads",
            primary: {
              serverConfig: {
                providers: [
                  codex,
                  provider({
                    instanceId: "opencode",
                    displayName: "OpenCode",
                    supportsTextGeneration: false,
                    setup: { canAuthenticate: true, canInstall: false },
                    auth: { status: "unauthenticated" },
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
  "the Threads model pickers leave out hidden models, but the fallback picker still lists a saved hidden fallback (#66956)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const inRow = (id: string, name: string | RegExp) =>
        Locator.inside(Locator.attr("id", id), HtmlLocator.role("button", { name }));
      const option = (name: string) => HtmlLocator.role("option", { name: `${name}, Codex` });
      const close = play.keydown(HtmlLocator.label("Search models"), "Escape");

      yield* play.click(inRow("default-model", "Default model: GPT-5"));
      yield* play.expect(option("GPT-5")).toExist();
      yield* play.expect(option("GPT-5.4")).toHaveCount(0);
      yield* play.expect(option("GPT-5.5")).toHaveCount(0);
      yield* close;

      yield* play.click(inRow("fallback-model", "Fallback model: GPT-5.4"));
      yield* play.expect(option("GPT-5")).toExist();
      yield* play.expect(option("GPT-5.4")).toExist();
      yield* play.expect(option("GPT-5.5")).toHaveCount(0);
      yield* close;

      yield* play.click(inRow("text-generation-model", "Text generation model: GPT-5"));
      yield* play.expect(option("GPT-5")).toExist();
      yield* play.expect(option("GPT-5.5")).toHaveCount(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/threads",
            primary: {
              serverConfig: {
                providers: [
                  provider({
                    ...CODEX_ENCODED,
                    models: [
                      { slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null },
                      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
                      { slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null },
                    ],
                  }),
                ],
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  defaultModelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5",
                  },
                  fallbackModelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                  textGenerationModelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5",
                  },
                  providerModelPreferences: {
                    [ProviderInstanceId.make("codex")]: {
                      hiddenModels: ["gpt-5.4", "gpt-5.5"],
                      modelOrder: [],
                    },
                  },
                },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
