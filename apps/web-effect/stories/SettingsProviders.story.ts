import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { codex, CODEX_ENCODED, provider } from "../testkit/fixtures/ServerData.ts";
import {
  makePlayApp,
  type PlayHost,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const claude = provider({
  instanceId: "claudeAgent",
  displayName: "Claude",
  models: [{ slug: "claude-haiku", name: "Claude Haiku", isCustom: false, capabilities: null }],
});

const providersApp = (url: string, primary: Omit<PlayHost, "environmentId"> = {}) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: { serverConfig: { providers: [codex, claude] }, ...primary },
    }),
    TestGlobalEvents.layer,
  );

it.effect(
  "a provider turns off, Refresh reloads secrets too, and a new instance is added and removed",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const settings = (yield* PlayServers).primary.settings;
      yield* play.expect(HtmlLocator.role("button", { name: "Select Codex" })).toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Enable Claude", checked: true }));
      yield* play
        .expect(HtmlLocator.role("switch", { name: "Enable Claude", checked: false }))
        .toExist();

      yield* play.click(HtmlLocator.role("button", { name: /^Refresh provider status/ }));
      yield* play
        .expect(HtmlLocator.role("button", { name: /^Refresh provider status/ }))
        .toExist();
      assert.isTrue(settings.providerRefreshes.at(-1)?.reloadSecrets);

      const addProvider = Locator.inside(
        Locator.attr("data-provider-list"),
        HtmlLocator.role("button", { name: "Add provider" }),
      );
      yield* play.click(addProvider);
      yield* play.click(Locator.text("Show more"));
      yield* play.expect(Locator.text("Or choose from ACP Registry")).toExist();
      yield* play.click(Locator.text("Show less"));
      yield* play.click(Locator.text("Configure manually"));
      yield* play.type(HtmlLocator.label("Label"), "Work");
      yield* play.click(Locator.text("Next"));
      yield* play.click(Locator.text("Add instance"));
      yield* play.expect(HtmlLocator.role("button", { name: "Select Work" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Delete instance codex_work" }));
      yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Select Work" })).toHaveCount(0);
    }).pipe(Effect.provide(providersApp("/settings/providers"))),
);

it.effect(
  "a provider page shows the server's latest status check, and a link naming an instance opens it",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Codex CLI went missing.", { exact: false })).toExist();
      yield* play
        .expect(
          Locator.and(
            Locator.attr("aria-pressed", "true"),
            HtmlLocator.role("button", { name: "Select Claude" }),
          ),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        providersApp(
          `/settings/providers?environmentId=${PRIMARY_ENVIRONMENT_ID}&instanceId=claudeAgent`,
          {
            serverConfig: {
              providers: [
                provider({
                  ...CODEX_ENCODED,
                  installed: false,
                  version: null,
                  status: "error",
                  auth: { status: "unknown" },
                  message: "Codex CLI went missing.",
                  models: [],
                }),
                claude,
              ],
            },
          },
        ),
      ),
    ),
);
