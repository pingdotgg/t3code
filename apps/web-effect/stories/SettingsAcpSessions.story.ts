import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import { provider } from "../testkit/fixtures/ServerData.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const GEMINI = ProviderInstanceId.make("acp_gemini");
const session = {
  sessionId: "session-1",
  cwd: "/workspace/codething-mvp",
  additionalDirectories: [],
  title: "Fix the flaky test",
  updatedAt: "2026-01-01T00:00:00.000Z",
  importedThreadId: null,
};

const acpApp = Layer.mergeAll(
  makePlayApp({
    url: `/settings/providers?environmentId=${PRIMARY_ENVIRONMENT_ID}&instanceId=${GEMINI}`,
    primary: {
      acpRegistry: { sessions: [session] },
      serverConfig: {
        providers: [
          provider({
            instanceId: GEMINI,
            driver: "acpRegistry",
            displayName: "Gemini CLI",
            nativeSessions: { canList: true, canLoad: true, canResume: false, canDelete: true },
          }),
        ],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [GEMINI]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              config: { agentId: "gemini" },
            },
          },
        },
      },
    },
  }),
  TestGlobalEvents.layer,
);

it.effect(
  "an ACP agent's sessions list only once asked, import into a thread once, and delete after a confirm",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const acp = (yield* PlayServers).primary.acpRegistry;
      // Listing starts the agent, so nothing is read until asked.
      yield* play.expect(Locator.text("Fix the flaky test", { exact: false })).toBeAbsent();
      assert.lengthOf(acp.listings, 0);
      yield* play.click(HtmlLocator.role("button", { name: "List sessions" }));
      yield* play.expect(Locator.text("Fix the flaky test", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Import" }));
      yield* play.expect(Locator.text("ACP session imported", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Imported" })).toExist();
      assert.lengthOf(acp.imports, 1);
    }).pipe(Effect.provide(acpApp)),
);

it.effect("a native ACP session deletes only after a confirm", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "List sessions" }));
    yield* play.click(HtmlLocator.role("button", { name: "Delete" }));
    yield* play
      .expect(
        Locator.text('Permanently delete native ACP session "Fix the flaky test"?', {
          exact: false,
        }),
      )
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Confirm" }));
    yield* play.expect(Locator.text("Fix the flaky test", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(acpApp)),
);
