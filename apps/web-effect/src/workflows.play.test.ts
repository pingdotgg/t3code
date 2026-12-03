import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  type ProviderUsageAccess,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";

import { AppNoDeps } from "./components/App.ts";
import { ConnectAgentView } from "./components/auth/ConnectAgentView.ts";
import { PairingScreen } from "./components/PairingScreen.ts";
import { AppRoute } from "./routes.ts";
import * as OnboardingApiFixtures from "./services/OnboardingApi.test-fixtures.ts";
import * as WorkflowsApi from "./services/WorkflowsApi.ts";
import * as WorkflowsApiFixtures from "./services/WorkflowsApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { underI18n } from "./i18n/I18n.test-fixtures.ts";

const makeTestLayer = (url: string) => LayersFixtures.makeTest({ url });

it.effect("answers a workflow question that requires a reason, then lists the run as done", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Hold" }));
    yield* play.expect(Locator.text("Hold needs a reason.")).toExist();

    yield* play.type(HtmlLocator.label("Reason for Ship release 2.0.1?"), "Waiting on QA");
    yield* play.click(HtmlLocator.role("button", { name: "Hold" }));

    yield* play.expect(Locator.text("Ship release 2.0.1?")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Needs you" }));
    yield* play.expect(Locator.text("Nothing waits on you.")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "All" }));
    yield* play.click(HtmlLocator.role("button", { name: /Nightly PR triage/ }));
    yield* play.expect(Locator.text("Posted review summaries on all 4 PRs.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("a waiting question keeps focus and its typed reason when the run's steps load", () =>
  Effect.gen(function* () {
    const stepsLoaded = yield* Deferred.make<void>();
    // The run's steps arrive only once the test lets them.
    const heldSteps = Layer.effect(
      WorkflowsApi.WorkflowsApi,
      Effect.map(WorkflowsApi.WorkflowsApi, (api) => ({
        ...api,
        getRun: (runId: string) =>
          Deferred.await(stepsLoaded).pipe(Effect.andThen(api.getRun(runId))),
      })),
    ).pipe(Layer.provide(WorkflowsApiFixtures.layerMemory));
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Loading steps…")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Add a reason" }));
      yield* play.type(HtmlLocator.label("Reason for Ship release 2.0.1?"), "Waiting on QA");
      yield* play.focus(HtmlLocator.role("button", { name: "Hold" }));

      yield* Deferred.succeed(stepsLoaded, undefined);
      yield* play.expect(HtmlLocator.role("navigation", { name: "Steps so far" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Hold" })).toBeFocused();
      yield* play
        .expect(HtmlLocator.label("Reason for Ship release 2.0.1?"))
        .toHaveValue("Waiting on QA");
    }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/workflows" }, heldSteps)));
  }),
);

it.effect("opens a run's transcript and pull request in tabs beside it, in the address", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.click(HtmlLocator.role("button", { name: "All" }));
    yield* play.click(HtmlLocator.role("button", { name: /Nightly PR triage/ }));
    yield* play.click(HtmlLocator.role("button", { name: /Transcript/ }));
    yield* play.expect(HtmlLocator.role("tab", { name: /review-agent · transcript/ })).toExist();
    yield* play
      .expect(HtmlLocator.role("button", { name: /Transcript/ }))
      .toHaveAttribute("aria-pressed", "true");
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("list", { name: "What the run touched" }),
        HtmlLocator.role("button", { name: /port T3 Code web app/ }),
      ),
    );
    yield* play
      .expect(HtmlLocator.role("tab", { name: /port T3 Code web app/ }))
      .toHaveAttribute("aria-selected", "true");
    const search = new URL(router.location().url, "http://t3.local").searchParams;
    assert.deepStrictEqual(JSON.parse(search.get("pane") ?? "null"), [
      { thread: "thread-1" },
      { kind: "pullRequest", key: "github:pingdotgg/t3code#142" },
    ]);

    yield* play.click(HtmlLocator.role("button", { name: "Close the pane" }));
    yield* play.expect(HtmlLocator.role("tab", { name: /port T3 Code web app/ })).toBeAbsent();
    assert.notMatch(router.location().url, /pane=/);
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("closes the run's right panel, reopens it, and shows a run its link names (#46644)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const panel = HtmlLocator.role("complementary", { name: "Release 2.0.1" });

    yield* play.expect(panel).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close Release 2.0.1" }));
    yield* play.expect(panel).toBeAbsent();
    assert.notMatch(router.location().url, /run=/);

    yield* play.click(HtmlLocator.role("button", { name: "Toggle right panel" }));
    yield* play.expect(panel).toExist();
    assert.match(router.location().url, /run=wf-2/);
    yield* play.click(HtmlLocator.role("button", { name: "Toggle right panel" }));
    yield* play.expect(panel).toBeAbsent();

    // Another page's link to the run, as a thread's "Open run" makes.
    yield* router.push(AppRoute.Workflows({ search: { run: "wf-1" } }));
    yield* play.expect(HtmlLocator.role("complementary", { name: "Nightly PR triage" })).toExist();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("an address naming an environment that is away says so, not another's runs", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Workflows({ search: { env: EnvironmentId.make("build-box") } }));
    yield* play.expect(Locator.text("build-box is not connected")).toExist();
    yield* play.expect(Locator.text("Ship release 2.0.1?")).toBeAbsent();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

it.effect("an address naming an environment still making its first connection waits for it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(AppRoute.Workflows({ search: { env: EnvironmentId.make("build-box") } }));
    yield* play.expect(Locator.text("Loading workflow runs…")).toExist();
    yield* play.expect(Locator.text("build-box is not connected")).toBeAbsent();
    yield* play.expect(Locator.text("Ship release 2.0.1?")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTest({
        url: "/workflows",
        environments: [
          LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
          {
            environmentId: EnvironmentId.make("build-box"),
            label: "build-box",
            primary: false,
            phase: "connecting",
            connectionPhase: "connecting",
            error: null,
            address: "https://build-box.example.com",
          },
        ],
        seeds: { "build-box": { shell: { projects: [], threads: [] } } },
      }),
    ),
  ),
);

it.effect("a pane link without its run says so instead of Loading forever", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.push(
      AppRoute.Workflows({ search: { pane: JSON.stringify([{ kind: "issue", key: "demo" }]) } }),
    );
    yield* play.expect(Locator.text("This link does not say which run this is from.")).toExist();
  }).pipe(Effect.provide(makeTestLayer("/workflows"))),
);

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

it.effect("leaving a workflow file with unsaved changes asks first", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
    // A new file is a draft until it is saved. (TestHost runs no mounts, so the editor itself
    // can't be typed in; WorkflowDefinitions.scene.test.ts covers its edits.)
    yield* play.click(HtmlLocator.role("button", { name: "New file" }));
    yield* play.type(HtmlLocator.label("File name"), "draft.ts");
    yield* play.click(HtmlLocator.role("button", { name: "Create" }));
    yield* play.expect(HtmlLocator.label("Source of draft.ts")).toExist();
    const editing = router.location().url;

    yield* router.push(AppRoute.Usage());
    yield* play
      .expect(Locator.text("Leave without saving? Your changes to this file are lost."))
      .toExist();
    assert.strictEqual(router.location().url, editing);
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    assert.strictEqual(router.location().url, editing);

    // The page's own breadcrumb is a search patch, which the draft stops as well.
    yield* play.click(HtmlLocator.role("button", { name: "Workflows" }));
    yield* play
      .expect(Locator.text("Leave without saving? Your changes to this file are lost."))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Leave" }));
    yield* play.expect(HtmlLocator.label("Source of draft.ts")).toBeAbsent();
    assert.strictEqual(router.location().url, "/workflows");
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
    yield* play.expect(Locator.text("Welcome to T3 Code")).toBeAbsent();
    assert.notMatch(router.location().url, /^\/welcome/);
  }).pipe(Effect.provide(welcomeWithClaude("/welcome#projects:elsewhere"))),
);

it.effect("a resume link for another known computer sets that computer up, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Welcome to T3 Code")).toExist();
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

    yield* play.expect(Locator.text("Welcome to T3 Code")).toExist();
    yield* play.expect(Locator.text("Find my projects")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Start without an agent" }));
    assert.notStrictEqual(router.location().url, "/welcome");
  }).pipe(Effect.provide(makeTestLayer("/welcome"))),
);
