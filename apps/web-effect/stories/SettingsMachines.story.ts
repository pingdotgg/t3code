import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
import { codex, provider } from "../testkit/fixtures/ServerData.ts";
import { makePlayApp, type PlayHost, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const BUILD_BOX = EnvironmentId.make("build-box");
const machinesApp = (box: Omit<PlayHost, "environmentId" | "label"> = {}) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/settings/labs",
      saved: [{ environmentId: BUILD_BOX, label: "Build box", ...box }],
    }),
    TestGlobalEvents.layer,
  );
const scope = HtmlLocator.role("button", { name: /^Environment scope: / });
const settingsMachine = Effect.map(Router.Router, (router) => {
  // The router reads untyped; this app's routes are AppRoute's.
  const route = router.location().route as AppRoute;
  return route._tag === "SettingsSection" ? route.search.machine : undefined;
});

it.effect(
  "a settings link's machine scopes the page, a picked machine is written and kept across sections, and pinning one leaves the pick",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* router.push(
        AppRoute.SettingsSection({ params: { section: "labs" }, search: { machine: BUILD_BOX } }),
      );
      yield* play
        .expect(HtmlLocator.role("button", { name: "Environment scope: Build box" }))
        .toExist();

      yield* play.click(scope);
      // Pinning in the picker leaves the picked machine as it was.
      yield* play.click(HtmlLocator.role("button", { name: "Pin Build box" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Unpin Build box" })).toExist();
      yield* play.expect(scope).toHaveAttribute("aria-expanded", "true");
      yield* play
        .expect(HtmlLocator.role("button", { name: "Environment scope: Build box" }))
        .toExist();
      yield* play.click(HtmlLocator.role("menuitem", { name: /^Local/ }));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Environment scope: Local" }))
        .toExist();
      assert.strictEqual(yield* settingsMachine, PRIMARY_ENVIRONMENT_ID);
      yield* play.click(HtmlLocator.role("button", { name: "Threads" }));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Environment scope: Local" }))
        .toExist();
      assert.strictEqual(yield* settingsMachine, PRIMARY_ENVIRONMENT_ID);

      // A link naming only an environment gains its machine, as a provider setup link does.
      yield* router.push(
        AppRoute.SettingsSection({
          params: { section: "labs" },
          search: { environmentId: BUILD_BOX },
        }),
      );
      yield* play
        .expect(HtmlLocator.role("button", { name: "Environment scope: Build box" }))
        .toExist();
      assert.strictEqual(yield* settingsMachine, BUILD_BOX);
    }).pipe(Effect.provide(machinesApp())),
);

it.effect(
  "Tools shows when any machine has the MCP gateway, and points at a server that failed to start there (#54291)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* router.push(AppRoute.SettingsSection({ params: { section: "general" } }));
      yield* play.click(HtmlLocator.role("button", { name: "1 MCP server needs attention" }));
      assert.strictEqual(router.location().url, `/settings/tools?machine=${BUILD_BOX}`);
      yield* play.expect(Locator.text("Failed to start in Codex", { exact: false })).toExist();

      yield* router.push(AppRoute.SettingsSection({ params: { section: "general" } }));
      const tools = HtmlLocator.role("button", { name: "Tools" });
      yield* play.click(tools);
      yield* play.expect(tools).toHaveAttribute("aria-current", "page");
      yield* play.type(HtmlLocator.role("combobox", { name: "Search settings" }), "mcp servers");
      yield* play.expect(Locator.text("MCP servers", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        machinesApp({
          serverConfig: {
            settings: DEFAULT_SERVER_SETTINGS,
            providers: [
              provider({
                ...codex,
                instanceId: "codex",
                mcpStartupFailures: [
                  { name: "tracker", canDisable: true, definedBy: "agent", projectId: null },
                ],
              }),
            ],
          },
        }),
      ),
    ),
);

it.effect(
  "an offline machine is offered in the scope, whose pages ask to reconnect, but Projects and Scheduled tasks show anyway",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const reconnect = Locator.text("Reconnect Build box to change its settings.", {
        exact: false,
      });
      yield* router.push(AppRoute.SettingsSection({ params: { section: "threads" } }));
      yield* play.click(scope);
      const buildBox = HtmlLocator.role("menuitem", { name: /^Build box/ });
      yield* play.expect(buildBox).toHaveText(/Offline/);
      yield* play.click(buildBox);
      yield* play.expect(reconnect).toExist();

      yield* router.push(AppRoute.SettingsSection({ params: { section: "scheduled-tasks" } }));
      yield* play.expect(reconnect).toBeAbsent();
      yield* router.push(
        AppRoute.SettingsSection({
          params: { section: "projects" },
          search: { machine: BUILD_BOX },
        }),
      );
      yield* play.expect(reconnect).toBeAbsent();

      // Sharing & access lists it too.
      yield* router.push(AppRoute.SettingsSection({ params: { section: "access" } }));
      yield* play.click(HtmlLocator.label("Environment"));
      yield* play.expect(HtmlLocator.role("option", { name: /^Build box/ })).toHaveText(/Offline/);
    }).pipe(
      Effect.provide(
        machinesApp({
          transport: (host) => {
            host.endpointBehavior().httpNetworkError = true;
          },
        }),
      ),
    ),
);
