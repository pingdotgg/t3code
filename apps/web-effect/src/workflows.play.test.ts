import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AppNoDeps } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import * as OnboardingApiFixtures from "./services/OnboardingApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const makeTestLayer = (url: string) => LayersFixtures.makeTest({ url });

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
