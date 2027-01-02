import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { scopeProjectKey } from "../src/components/settings/CoreScopeSentence.ts";
import type { ProjectItem } from "../src/model.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { codex, replay } from "../testkit/fixtures/ServerData.ts";

const projectKey = scopeProjectKey({
  environmentId: PRIMARY_ENVIRONMENT_ID,
  id: ProjectId.make("proj-1"),
  workspaceRoot: "/workspace/codething-mvp",
} as ProjectItem);

const LINEAR = IssueTrackerKind.make("linear");
const sourceControlApp = (url: string) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: {
        issues: {
          trackers: {
            trackers: [
              {
                tracker: LINEAR,
                displayName: "Linear",
                host: "linear.app",
                scopeNoun: "team",
                credential: { label: "Personal API key", helpUrl: null },
                connected: false,
                account: null,
                detail: null,
                scopes: [],
              },
            ],
            bindings: {},
          },
          credentials: {
            linear: {
              account: "dev@example.com",
              scopes: [{ key: "ENG", name: "Engineering" }],
            },
          },
        },
      },
    }),
    TestGlobalEvents.layer,
  );

it.effect("a GitHub token saves, and a Linear key connects and binds a project to a team", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Toggle GitHub details" }));
    yield* play.type(HtmlLocator.label("GitHub token"), "ghp_secret");
    yield* play.click(HtmlLocator.role("button", { name: "Save" }));
    yield* play.expect(Locator.text("Saved for github.com.", { exact: false })).toExist();

    // A tracker key commits like a draft field.
    yield* play.click(HtmlLocator.role("button", { name: "Toggle Linear details" }));
    yield* play.change(HtmlLocator.label("Personal API key"), "lin_api_key");
    yield* play
      .expect(
        Locator.text(
          "Connected as dev@example.com · no projects linked yet. Link one to a Linear team to list its issues.",
          { exact: false },
        ),
      )
      .toExist();
    const picker = HtmlLocator.role("button", { name: "Linear team for codething-mvp" });
    yield* play.expect(picker).toHaveText("Not bound");
    yield* play.click(picker);
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "Engineering (ENG)" }));
    yield* play
      .expect(Locator.text("Connected as dev@example.com · 1 project linked", { exact: false }))
      .toExist();
    yield* play.expect(picker).toHaveText("Engineering");
  }).pipe(Effect.provide(sourceControlApp("/settings/source-control"))),
);

it.effect(
  "source control shows its account, turns off offering GitHub, opens a writer model, and saves a project's auto pull as its override",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const host = (yield* PlayServers).primary.host;
      yield* play.click(
        HtmlLocator.role("button", { name: "Toggle source control account visibility" }),
      );
      yield* play.expect(Locator.text("octocat", { exact: false })).toExist();
      const offer = (checked: boolean) =>
        HtmlLocator.role("switch", {
          name: "Offer GitHub when adding or publishing a project",
          checked,
        });
      yield* play.click(offer(true));
      yield* play.expect(offer(false)).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.click(
        HtmlLocator.role("switch", { name: "Use a separate source control writer model" }),
      );
      // The default model is not one Codex lists here, so the switch starts on one it does.
      yield* play.expect(HtmlLocator.role("button", { name: /: GPT-5$/ })).toExist();

      yield* router.push(
        AppRoute.SettingsSection({
          params: { section: "source-control" },
          search: { project: projectKey },
        }),
      );
      yield* play.click(HtmlLocator.role("switch", { name: "Default automatic pull" }));
      const settings = host.serverConfig.settings;
      assert.isFalse(settings.defaultAutoPull);
      assert.isTrue(settings.projectSettingsOverrides[ProjectId.make("proj-1")]?.defaultAutoPull);
    }).pipe(Effect.provide(sourceControlApp("/settings/source-control"))),
);

const STUDIO = EnvironmentId.make("studio");

it.effect(
  "with every environment picked, the layers menu groups them by value and applies one to all, and a separate model starts from one every environment has (#63539)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      yield* play.click(
        HtmlLocator.role("button", {
          name: "Mixed across selected environments. Show where this value comes from",
        }),
      );
      yield* play.expect(Locator.text("Studio", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Apply to all" }));
      assert.isTrue(servers.primary.host.serverConfig.settings.defaultAutoPull);

      // Studio has no Codex, so the writer model starts from the replay model both have, as apps/web.
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.click(
        HtmlLocator.role("switch", { name: "Use a separate source control writer model" }),
      );
      yield* play.expect(HtmlLocator.role("button", { name: /: Showcase$/ })).toExist();
      yield* play
        .expect(Locator.text("Model unavailable on Studio.", { exact: false }))
        .toBeAbsent();
      for (const host of [servers.primary.host, servers.get(STUDIO).host]) {
        assert.strictEqual(
          host.serverConfig.settings.sourceControlWriterModelSelection?.model,
          "showcase",
        );
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/source-control",
            primary: {
              serverConfig: {
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  textGenerationModelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5",
                  },
                },
              },
            },
            saved: [
              {
                environmentId: STUDIO,
                label: "Studio",
                serverConfig: {
                  providers: [replay],
                  settings: { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
                },
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const codexModelSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  textGenerationModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
};

it.effect(
  "a model whose instance runs another driver elsewhere is kept off that environment, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.click(
        HtmlLocator.role("switch", { name: "Use a separate source control writer model" }),
      );
      yield* play
        .expect(
          Locator.text("Model unavailable on Studio. Kept the existing selection there.", {
            exact: false,
          }),
        )
        .toExist();
      assert.isNull(
        servers.get(STUDIO).host.serverConfig.settings.sourceControlWriterModelSelection,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/source-control",
            primary: { serverConfig: { settings: codexModelSettings } },
            saved: [
              {
                environmentId: STUDIO,
                label: "Studio",
                serverConfig: {
                  // The same instance id and model, on another driver.
                  providers: [{ ...codex, driver: ProviderDriverKind.make("opencode") }],
                  settings: codexModelSettings,
                },
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("a row an administrator's policy locks offers no Apply to all", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(
      HtmlLocator.role("button", {
        name: "Mixed across selected environments. Show where this value comes from",
      }),
    );
    yield* play.expect(Locator.text("Studio", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Apply to all" })).toHaveCount(0);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/source-control",
          primary: {
            serverConfig: {
              managedPolicy: { organization: "Acme", lockedSettings: ["defaultAutoPull"] },
            },
          },
          saved: [
            {
              environmentId: STUDIO,
              label: "Studio",
              serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true } },
            },
          ],
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

const reviewGuideSettings = { ...codexModelSettings, reviewGuidesEnabled: true };

it.effect(
  "a review guide model is kept off an environment whose provider can't investigate a checkout, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.click(HtmlLocator.role("switch", { name: "Use a separate review guide model" }));
      yield* play
        .expect(
          Locator.text("Model unavailable on Studio. Kept the existing selection there.", {
            exact: false,
          }),
        )
        .toExist();
      assert.isNull(servers.get(STUDIO).host.serverConfig.settings.reviewGuideModelSelection);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/source-control",
            primary: { serverConfig: { settings: reviewGuideSettings } },
            saved: [
              {
                environmentId: STUDIO,
                label: "Studio",
                serverConfig: {
                  // The same driver and model, but this build can't look around a checkout.
                  providers: [{ ...codex, investigatesCheckout: false }],
                  settings: reviewGuideSettings,
                },
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const LOCAL_LLM = ProviderInstanceId.make("local-llm");
// The server lists a saved text generator among its providers, with the models it serves.
const localLlm = {
  ...codex,
  instanceId: LOCAL_LLM,
  displayName: "Local LLM",
  models: [{ slug: "qwen-coder", name: "Qwen Coder", isCustom: false, capabilities: null }],
};
const generatorSettings = (baseUrl: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  textGenerators: {
    [LOCAL_LLM]: { kind: "openaiCompatible" as const, baseUrl, apiKey: "", enabled: true },
  },
  textGenerationModelSelection: { instanceId: LOCAL_LLM, model: "qwen-coder" },
});

it.effect(
  "a text generator's model is kept off an environment whose generator of that id reaches another API, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.click(
        HtmlLocator.role("switch", { name: "Use a separate source control writer model" }),
      );
      yield* play
        .expect(
          Locator.text("Model unavailable on Studio. Kept the existing selection there.", {
            exact: false,
          }),
        )
        .toExist();
      assert.isNull(
        servers.get(STUDIO).host.serverConfig.settings.sourceControlWriterModelSelection,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/source-control",
            primary: {
              serverConfig: {
                providers: [codex, localLlm],
                settings: generatorSettings("http://127.0.0.1:1234/v1"),
              },
            },
            saved: [
              {
                environmentId: STUDIO,
                label: "Studio",
                serverConfig: {
                  // No model here that Local also runs, so the seed stays Local's own.
                  providers: [localLlm],
                  settings: generatorSettings("http://studio.lan:1234/v1"),
                },
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "Source control names Bitbucket's two products apart even when the server calls both Bitbucket, as apps/web (#64631)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(HtmlLocator.label("Toggle Bitbucket Cloud details")).toExist();
      yield* play.expect(HtmlLocator.label("Toggle Bitbucket Data Center details")).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/source-control",
            primary: {
              sourceControl: {
                providers: (["bitbucket", "bitbucket-data-center"] as const).map((kind) => ({
                  kind: SourceControlProviderKind.make(kind),
                  // Older servers report this for both.
                  label: "Bitbucket",
                  status: "missing" as const,
                  version: Option.none(),
                  installHint: "Install the Bitbucket CLI",
                  detail: Option.none(),
                  auth: {
                    status: "unknown" as const,
                    account: Option.none(),
                    host: Option.none(),
                    detail: Option.none(),
                  },
                })),
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "hiding a provider's accounts also hides the account it is authenticated as, as apps/web (#69267)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const shown = Locator.text("octocat", { exact: true });
      yield* play.click(HtmlLocator.role("button", { name: "Toggle GitHub details" }));
      yield* play.click(HtmlLocator.role("button", { name: "Reveal GitHub accounts" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Hide GitHub accounts" })).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Toggle source control account visibility" }))
        .toHaveText("octocat");

      yield* play.click(HtmlLocator.role("button", { name: "Hide GitHub accounts" }));
      yield* play.expect(shown).toBeAbsent();

      // The account named above, revealed alone, is hidden by the accounts button too.
      yield* play.click(
        HtmlLocator.role("button", { name: "Toggle source control account visibility" }),
      );
      yield* play.expect(shown).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Hide GitHub accounts" }));
      yield* play.expect(shown).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/source-control",
            primary: {
              sourceControl: {
                githubAccounts: [
                  { host: "github.com", account: "octocat", active: true, authenticated: true },
                  { host: "github.com", account: "octo-work", active: false, authenticated: true },
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
