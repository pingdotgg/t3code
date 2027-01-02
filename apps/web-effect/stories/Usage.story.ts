import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { type UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { storedLocally, writeFromAnotherTab } from "../testkit/FakeBrowser.ts";
import { USAGE_SUMMARY } from "../testkit/fixtures/Usage.ts";
import { codex, provider, replay } from "../testkit/FakeServer.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const claude = provider({
  instanceId: "claudeAgent",
  displayName: "Claude",
  auth: { status: "authenticated", label: "Max" },
  usageLimits: {
    checkedAt: "2026-11-26T12:00:00.000Z",
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 38,
        resetsAt: "2026-11-26T15:00:00.000Z",
        windowDurationMins: 300,
      },
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 65,
        resetsAt: "2026-11-29T00:00:00.000Z",
        windowDurationMins: 10080,
      },
    ],
    resetCredits: { availableCount: 1 },
  },
});

const answered: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("claudeAgent")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      usageAccess: "allowed",
    },
    [ProviderInstanceId.make("codex")]: {
      driver: ProviderDriverKind.make("codex"),
      usageAccess: "allowed",
    },
  },
};

const PREFERENCES_KEY = "t3code:usage-page-preferences:v1";

const usageApp = (settings: ServerSettings, usageLimitSources?: UsageLimitSourceSnapshots) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/usage",
      primary: {
        serverConfig: {
          providers: [replay, codex, claude],
          settings,
          ...(usageLimitSources === undefined ? {} : { usageLimitSources }),
        },
      },
    }),
    TestGlobalEvents.layer,
  );

it.effect(
  "Usage shows totals by metric and a model's detail, saves a model price whose destination stays a choice (#50692), and spends a reset credit",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;

      // apps/web opens Usage on Limits until a tab is picked.
      yield* play.expect(Locator.text("35%", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Cost" }));
      yield* play.expect(Locator.text("$4.82", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Tokens" }));
      yield* play.expect(Locator.text("Daily processed tokens", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /claude-opus-4-5/ }));
      yield* play.expect(Locator.text("Cache hit", { exact: false })).toExist();
      const modelDialog = HtmlLocator.role("dialog", { name: "claude-opus-4-5" });
      yield* play.click(Locator.inside(modelDialog, HtmlLocator.role("button", { name: "Close" })));

      yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Model prices" }));
      yield* play.click(HtmlLocator.role("button", { name: "Add model price" }));
      yield* play.type(HtmlLocator.label("New model ID"), "gpt-x");
      // Set price opens the dialog on a row naming only a model, so its destination stays open.
      const applyTo = HtmlLocator.role("button", { name: /^Apply to/ });
      yield* play.expect(applyTo).toBeDisabled(false);
      yield* play.type(HtmlLocator.label("Input price for gpt-x"), "abc");
      yield* play
        .expect(Locator.text("Use non-negative numbers for prices.", { exact: false }))
        .toExist();
      yield* play.type(HtmlLocator.label("Input price for gpt-x"), "1.5");
      yield* play.expect(applyTo).toBeDisabled();
      yield* play.type(HtmlLocator.label("Output price for gpt-x"), "6");
      yield* play.click(HtmlLocator.role("button", { name: "Save changes" }));
      yield* play.expect(Locator.text("Saved", { exact: false })).toExist();
      assert.deepStrictEqual(Object.keys(host.serverConfig.settings.usagePriceOverrides ?? {}), [
        "gpt-x",
      ]);
      const pricesDialog = HtmlLocator.role("dialog", { name: "Custom model prices" });
      yield* play.click(
        Locator.inside(pricesDialog, HtmlLocator.role("button", { name: "Close" })),
      );

      yield* play.click(HtmlLocator.role("button", { name: "Limits" }));
      yield* play.click(HtmlLocator.role("button", { name: /Weekly|35% left/ }));
      yield* play.click(HtmlLocator.role("button", { name: "Use reset" }));
      yield* play.click(HtmlLocator.role("button", { name: "Use credit" }));
      yield* play
        .expect(Locator.text("Reset applied. Your windows have cleared.", { exact: false }))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Use reset" })).toBeAbsent();
      yield* play.expect(Locator.text("35%", { exact: false })).toBeAbsent();
    }).pipe(Effect.provide(usageApp(answered))),
);

const resetHeld = Deferred.makeUnsafe<void>();

it.effect("Usage reads Using… only on the reset being spent, as apps/web (#64708)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const weekly = HtmlLocator.role("button", { name: /Weekly|35% left/ });
    yield* play.click(weekly);
    const use = HtmlLocator.role("button", { name: "Use" });
    yield* play.click(Locator.make("the first Use", (root) => use.all(root).slice(0, 1)));
    yield* play.click(HtmlLocator.role("button", { name: "Use credit" }));
    yield* play.click(weekly);
    yield* play.expect(HtmlLocator.role("button", { name: "Using…" })).toHaveCount(1);
    yield* play.expect(use).toHaveCount(1);
    yield* play.expect(use).toBeDisabled();
    yield* Deferred.succeed(resetHeld, undefined);
    yield* play
      .expect(Locator.text("Reset applied. Your windows have cleared.", { exact: false }))
      .toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/usage",
          primary: {
            serverConfig: {
              providers: [
                replay,
                codex,
                {
                  ...claude,
                  usageLimits: {
                    ...claude.usageLimits!,
                    resetCredits: {
                      availableCount: 2,
                      options: [
                        {
                          creditId: "weekly",
                          label: "Weekly reset",
                          description: "Clears the weekly window.",
                          availableCount: 1,
                        },
                        {
                          creditId: "fable",
                          label: "Fable reset",
                          description: "Clears the Fable window.",
                          availableCount: 1,
                        },
                      ],
                    },
                  },
                },
              ],
              settings: answered,
            },
            usage: { resetCreditHeld: Deferred.await(resetHeld) },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("Usage lists a hub's quota accounts under Limits, as apps/web (#49716)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("heading", { name: "Gateway" })).toHaveCount(1);
    yield* play.expect(HtmlLocator.role("heading", { name: "Team pool" })).toExist();
    yield* play.expect(Locator.text("Daily", { exact: false })).toExist();
    yield* play.expect(Locator.text("75% left", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      usageApp(answered, [
        {
          id: UsageLimitSourceId.make("gateway"),
          kind: "http",
          label: "Gateway",
          endpoint: "http://100.64.0.1:8320/quota",
          checkedAt: "2026-11-26T00:00:00.000Z",
          accounts: [],
          quotaAccounts: [
            {
              id: "team",
              label: "Team pool",
              windows: [{ id: "daily", kind: "session", label: "Daily", usedPercent: 25 }],
            },
          ],
        },
      ]),
    ),
  ),
);

it.effect("Usage asks which agents' usage to read and saves the answer for each", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const host = (yield* PlayServers).primary.host;

    yield* play.expect(Locator.text("Show agent usage?", { exact: false })).toExist();
    yield* play.expect(Locator.text("Session history and sign-in", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("switch", { name: "Codex" }));
    yield* play.click(HtmlLocator.role("button", { name: "Allow" }));
    yield* play.expect(Locator.text("Show agent usage?", { exact: false })).toBeAbsent();
    const access = (id: string) =>
      host.serverConfig.settings.providerInstances[ProviderInstanceId.make(id)]?.usageAccess;
    assert.deepStrictEqual([access("claudeAgent"), access("codex")], ["allowed", "denied"]);
  }).pipe(Effect.provide(usageApp(DEFAULT_SERVER_SETTINGS))),
);

it.effect(
  "Usage keeps a filter another tab saved when this tab picks a metric, as apps/web (#70186)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("35%", { exact: false })).toExist();
      yield* writeFromAnotherTab(
        PREFERENCES_KEY,
        '{"metric":"limits","windowDays":7,"hiddenProviders":["codex"]}',
      );
      yield* play.click(HtmlLocator.role("button", { name: "Cost" }));
      yield* play.expect(Locator.text("$4.82", { exact: false })).toExist();
      assert.strictEqual(
        (yield* storedLocally).local?.[PREFERENCES_KEY],
        '{"metric":"cost","windowDays":7,"hiddenProviders":["codex"]}',
      );
    }).pipe(Effect.provide(usageApp(answered))),
);

const antigravity = provider({
  instanceId: "antigravity",
  displayName: "Antigravity",
  auth: { status: "authenticated", label: "Pro" },
  usageLimits: {
    checkedAt: "2026-11-26T12:00:00.000Z",
    windows: [
      { id: "gemini-weekly", kind: "weekly", label: "Gemini weekly", usedPercent: 40 },
      // agy reports dust such as 0.0003% on quotas nobody has touched.
      { id: "claude-weekly", kind: "weekly", label: "Claude weekly", usedPercent: 0.0003 },
    ],
  },
});

it.effect(
  "Antigravity's untouched Claude limits wait behind Other models, a choice kept for apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Gemini weekly", { exact: false })).toExist();
      yield* play.expect(Locator.text("Claude weekly", { exact: false })).toHaveCount(0);
      yield* play.click(HtmlLocator.role("button", { name: "More actions for Antigravity" }));
      yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "Other models" }));
      yield* play.expect(Locator.text("Claude weekly", { exact: false })).toExist();
      assert.strictEqual(
        (yield* storedLocally).local?.["t3code:usage-limits:show-other-models"],
        "true",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/usage",
            primary: {
              serverConfig: {
                providers: [replay, antigravity],
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  providerInstances: {
                    [ProviderInstanceId.make("antigravity")]: {
                      driver: ProviderDriverKind.make("antigravity"),
                      usageAccess: "allowed",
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

// The saved scan lists Opus while a source still scans, the plain read drops it, and the read that
// waits for the slow source brings it back.
const dropped = Deferred.makeUnsafe<void>();
const returned = Deferred.makeUnsafe<void>();
const scanning = {
  ...USAGE_SUMMARY,
  sources: USAGE_SUMMARY.sources.map((source) => ({ ...source, refreshing: true as const })),
};

it.effect(
  "Usage keeps a model's details closed once it leaves the results and comes back, as apps/web (#70805)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const modelDialog = HtmlLocator.role("dialog", { name: "claude-opus-4-5" });
      yield* play.click(HtmlLocator.role("button", { name: "Tokens" }));
      yield* play.click(HtmlLocator.role("button", { name: /claude-opus-4-5/ }));
      yield* play.expect(modelDialog).toExist();

      yield* Deferred.succeed(dropped, undefined);
      yield* play.expect(modelDialog).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: /claude-opus-4-5/ })).toBeAbsent();

      yield* Deferred.succeed(returned, undefined);
      yield* play.expect(HtmlLocator.role("button", { name: /claude-opus-4-5/ })).toExist();
      yield* play.expect(modelDialog).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/usage",
            primary: {
              serverConfig: { providers: [replay, codex, claude], settings: answered },
              usage: {
                readSummary: (input) =>
                  input.provisional === true
                    ? Effect.succeed(scanning)
                    : input.awaitRefresh === true
                      ? Effect.as(Deferred.await(returned), USAGE_SUMMARY)
                      : Effect.as(Deferred.await(dropped), {
                          ...scanning,
                          buckets: scanning.buckets.filter(
                            (bucket) => bucket.model !== "claude-opus-4-5",
                          ),
                        }),
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
