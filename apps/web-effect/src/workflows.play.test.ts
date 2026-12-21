import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceId,
  type ProviderUsageAccess,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";

import { AppNoDeps } from "./components/App.ts";
import { ConnectAgentView } from "./components/auth/ConnectAgentView.ts";
import { PairingScreen } from "./components/PairingScreen.ts";
import { AppRoute } from "./routes.ts";
import * as OnboardingApiFixtures from "./services/OnboardingApi.test-fixtures.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as WorkflowsApiFixtures from "./services/WorkflowsApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { underI18n } from "./i18n/I18n.test-fixtures.ts";
import { loadLocale } from "./i18n/messages.ts";

const makeTestLayer = (url: string) => LayersFixtures.makeTest({ url });

it.effect("a hosted pairing link opens its own page even in a paired browser", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Pair({ search: { host: "https://box.example.com" } }));
    // The test host has no address bar, so the token is missing, as a link cut short reads.
    yield* play
      .expect(Locator.text("This pairing link is missing its backend host or token."))
      .toExist();
    assert.match(router.location().url, /^\/pair\?host=/);
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("shows usage totals, switches metrics, opens a model, and lists limits", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    // apps/web opens Usage on Limits until a tab is picked.
    yield* play.expect(Locator.text("35%")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cost" }));
    yield* play.expect(Locator.text("$4.82")).toExist();
    yield* play.expect(Locator.text("Muse Code")).toHaveCount(0);
    yield* play.click(HtmlLocator.role("button", { name: "Tokens" }));
    yield* play.expect(Locator.text("Daily processed tokens")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /claude-opus-4-5/ }));
    yield* play.expect(Locator.text("Cache hit")).toExist();
    const modelDialog = HtmlLocator.role("dialog", { name: "claude-opus-4-5" });
    yield* play.click(Locator.inside(modelDialog, HtmlLocator.role("button", { name: "Close" })));

    yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Model prices" }));
    const applyTo = HtmlLocator.role("button", { name: /^Apply to/ });
    const allEnvironments = HtmlLocator.role("menuitemcheckbox", { name: "All environments" });
    yield* play.click(applyTo);
    yield* play.click(allEnvironments);
    yield* play
      .expect(Locator.text("Select an environment to see and change its model prices."))
      .toExist();
    yield* play.click(allEnvironments);
    yield* play.keydown(allEnvironments, "Escape");
    yield* play.click(HtmlLocator.role("button", { name: "Add model price" }));
    yield* play.type(HtmlLocator.label("New model ID"), "gpt-x");
    yield* play
      .expect(HtmlLocator.label("New model ID"))
      .toHaveAttribute("list", "usage-price-models");
    yield* play
      .expect(
        Locator.inside(
          Locator.attr("id", "usage-price-models"),
          Locator.attr("value", "claude-opus-4-5"),
        ),
      )
      .toExist();
    yield* play.type(HtmlLocator.label("Input price for gpt-x"), "abc");
    yield* play.expect(Locator.text("Use non-negative numbers for prices.")).toExist();
    yield* play.type(HtmlLocator.label("Input price for gpt-x"), "1.5");
    yield* play.type(HtmlLocator.label("Output price for gpt-x"), "6");
    yield* play.click(HtmlLocator.role("button", { name: "Save changes" }));
    yield* play.expect(Locator.text("Saved")).toExist();
    const pricesDialog = HtmlLocator.role("dialog", { name: "Custom model prices" });
    yield* play.click(Locator.inside(pricesDialog, HtmlLocator.role("button", { name: "Close" })));

    yield* play.click(HtmlLocator.role("button", { name: "Limits" }));
    yield* play.click(HtmlLocator.role("button", { name: /Weekly|35% left/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Use reset" }));
    yield* play.click(HtmlLocator.role("button", { name: "Use credit" }));
    yield* play.expect(Locator.text("Reset applied. Your windows have cleared.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/usage"))),
);

it.effect("a price row naming only a model leaves where to apply it open (#50692)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: /All environments/ }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Model prices" }));
    yield* play.click(HtmlLocator.role("button", { name: "Add model price" }));
    // Set price opens the dialog on such a row, so its destination stays a choice.
    yield* play.type(HtmlLocator.label("New model ID"), "gpt-x");
    const applyTo = HtmlLocator.role("button", { name: /^Apply to/ });
    yield* play.expect(applyTo).toBeDisabled(false);
    yield* play.type(HtmlLocator.label("Input price for gpt-x"), "2");
    yield* play.expect(applyTo).toBeDisabled();
  }).pipe(Effect.provide(makeTestLayer("/usage"))),
);

it.effect("Usage token counts use the app language's decimal separator", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Tokens" }));
    yield* play.expect(Locator.text("1.50M")).toExist();

    // The catalog is a lazy chunk; load it here so the switch does not race the import.
    yield* loadLocale("de");
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({ language: "de" });
    yield* play.expect(Locator.text("1,50M")).toExist();
    yield* settings.updateClientSettings({ language: "en" });
  }).pipe(Effect.provide(makeTestLayer("/usage"))),
);

it.effect("lists a hub's quota accounts under Limits, as apps/web (#49716)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const gateway = HtmlLocator.role("heading", { name: "Gateway" });
    yield* play.expect(gateway).toHaveCount(1);
    yield* play.expect(HtmlLocator.role("heading", { name: "Team pool" })).toExist();
    yield* play.expect(Locator.text("Daily")).toExist();
    yield* play.expect(Locator.text("75% left")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/usage" },
        WorkflowsApiFixtures.makeMemory({
          ...WorkflowsApiFixtures.defaultWorkflowsMemoryState,
          usage: {
            usageLimitSources: [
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
            ],
          },
        }),
      ),
    ),
  ),
);

it.effect("asks which agents' usage to read and saves the answer for each", () =>
  Effect.gen(function* () {
    const access = yield* SubscriptionRef.make<
      Readonly<Record<ProviderInstanceId, ProviderUsageAccess>>
    >({});
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

      yield* play.expect(Locator.text("Show agent usage?")).toExist();
      yield* play.expect(Locator.text("Session history and sign-in")).toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Codex" }));
      yield* play.click(HtmlLocator.role("button", { name: "Allow" }));
      yield* play.expect(Locator.text("Show agent usage?")).toBeAbsent();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/usage" },
          WorkflowsApiFixtures.makeMemory({
            ...WorkflowsApiFixtures.defaultWorkflowsMemoryState,
            usage: { access },
          }),
        ),
      ),
    );
    assert.deepStrictEqual(yield* SubscriptionRef.get(access), {
      [ProviderInstanceId.make("claudeAgent")]: "allowed",
      [ProviderInstanceId.make("codex")]: "denied",
    });
  }),
);

const onboardingLayer = LayersFixtures.makeTest();

it.effect("pairs with a token after a rejected one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PairingScreen), { reason: "Not authenticated" });

    yield* play.type(HtmlLocator.label("Pairing token"), "wrong");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    yield* play
      .expect(Locator.text("Invalid pairing token. Check the token and try again."))
      .toExist();

    yield* play.type(HtmlLocator.label("Pairing token"), "test-token-123");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    assert.deepStrictEqual(play.root.emitted, [{ _tag: "Paired" }]);
  }).pipe(Effect.provide(onboardingLayer)),
);

it.effect("arms agent sign-in approval and follows the picked access level", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(ConnectAgentView), {});

    yield* play.expect(Locator.text("Connect Claude Code")).toExist();
    // Approve stays off for a moment after the page shows.
    yield* play.expect(HtmlLocator.role("button", { name: "Approve Read only" })).toBeDisabled();
    yield* TestClock.adjust("1 second");
    yield* play.click(HtmlLocator.role("radio", { name: /Full access/ }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Approve Full access" }))
      .toBeDisabled(false);
  }).pipe(Effect.provide(onboardingLayer)),
);

const readyClaude = Schema.decodeSync(ServerProvider)({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-26T12:00:00.000Z",
  models: [],
});

it.effect("welcome reads no agent history until asked, then lists the projects it found", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("Bring in your projects")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /Review all/ })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Find my projects" }));
    yield* play.click(HtmlLocator.role("button", { name: /Review all/ }));
    yield* play.expect(Locator.text("/Users/memory/code/t3code")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/welcome" },
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          welcome: {
            ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
            providers: [readyClaude],
          },
        }),
      ),
    ),
  ),
);

const welcomeWithClaude = (url: string) =>
  LayersFixtures.makeTestWith(
    { url },
    OnboardingApiFixtures.makeMemory({
      ...OnboardingApiFixtures.defaultOnboardingMemoryState,
      welcome: {
        ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
        providers: [readyClaude],
      },
    }),
  );

it.effect("Settings' import link opens welcome reviewing this computer's projects", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("/Users/memory/code/t3code")).toExist();
  }).pipe(Effect.provide(welcomeWithClaude("/welcome#projects:local"))),
);

it.effect("an import link for another computer leaves welcome instead of using this one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Set up your agents")).toBeAbsent();
    assert.notMatch(router.location().url, /^\/welcome/);
  }).pipe(Effect.provide(welcomeWithClaude("/welcome#projects:elsewhere"))),
);

it.effect("a resume link for another known computer sets that computer up, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Set up your agents")).toExist();
    assert.match(router.location().url, /^\/welcome/);
    // It asks the build box, which this test can't reach, not this computer's ready agent.
    yield* play.expect(HtmlLocator.role("alert")).toExist();
    yield* play.expect(Locator.text("Bring in your projects")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          url: "/welcome#agents:remote-env",
          environments: [
            LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
            {
              environmentId: EnvironmentId.make("remote-env"),
              label: "Build box",
              primary: false,
              phase: "connected",
              error: null,
              address: "https://build-box.example",
            },
          ],
        },
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          welcome: {
            ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
            providers: [readyClaude],
          },
        }),
      ),
    ),
  ),
);

it.effect("welcome without an agent scans nothing and starts", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.expect(Locator.text("Set up your agents")).toExist();
    yield* play.expect(Locator.text("Find my projects")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Start without an agent" }));
    assert.notStrictEqual(router.location().url, "/welcome");
  }).pipe(Effect.provide(makeTestLayer("/welcome"))),
);

const missingClaude = Schema.decodeSync(ServerProvider)({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  enabled: true,
  installed: false,
  version: null,
  status: "error",
  auth: { status: "unknown" },
  checkedAt: "2026-11-26T12:00:00.000Z",
  models: [],
  setup: { canInstall: true, canAuthenticate: true },
});

it.effect("welcome installs Claude Code, then signs in with a pasted code (#49783)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Set up your agents.")).toExist();
    yield* play.expect(Locator.text("Projects · after your first agent is ready")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Set up Claude" }));
    yield* play.expect(Locator.text("Installed · 1.0.0")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Open claude.ai" }));
    yield* play
      .expect(Locator.text("claude.ai shows a code when you finish. Paste it here."))
      .toExist();
    yield* play.type(HtmlLocator.label("Code from claude.ai"), "code-123");
    yield* play.click(HtmlLocator.role("button", { name: "Finish" }));
    yield* play.expect(Locator.text("You're set.")).toExist();
    yield* play.expect(Locator.text("Bring in your projects")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/welcome" },
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          welcome: {
            ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
            providers: [missingClaude],
          },
        }),
      ),
    ),
  ),
);

const failingCodex = Schema.decodeSync(ServerProvider)({
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "0.51.0",
  status: "error",
  message: "Codex could not start.",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-26T12:00:00.000Z",
  models: [],
});

it.effect(
  "an agent's settings on welcome open that instance's provider settings, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.click(HtmlLocator.role("button", { name: "Details: Codex" }));
      const url = new URL(router.location().url, "http://localhost");
      assert.strictEqual(url.pathname, "/settings/providers");
      assert.strictEqual(url.searchParams.get("instanceId"), "codex");
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/welcome" },
          OnboardingApiFixtures.makeMemory({
            ...OnboardingApiFixtures.defaultOnboardingMemoryState,
            welcome: {
              ...OnboardingApiFixtures.defaultOnboardingMemoryState.welcome,
              providers: [failingCodex],
            },
          }),
        ),
      ),
    ),
);
