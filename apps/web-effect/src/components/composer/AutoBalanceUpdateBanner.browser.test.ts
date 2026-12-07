import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import * as UpdateEverything from "../../services/desktop/UpdateEverything.ts";
import * as UpdateFleet from "../../services/desktop/UpdateFleet.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as Toast from "../../ui/Toast.ts";
import { CLIENT_VERSION } from "../settings/connections/ServerUpdate.ts";
import { AutoBalanceUpdateBanner } from "./AutoBalanceUpdateBanner.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";

const KEY = "t3code:version-mismatch-dismissals:v1";
const STUDIO = EnvironmentId.make("studio");

const Harness = Html.component({
  name: "AutoBalanceUpdateBannerHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: {},
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            AutoBalanceUpdateBanner(h, {
              props: { environmentIds: [STUDIO] },
            }),
          ],
        }),
    }),
});

const behindFleet = (updated: Array<string>) =>
  UpdateFleet.layerFor({
    machines: [
      {
        environmentId: STUDIO,
        label: "Studio",
        connected: true,
        canMaintain: true,
        hostedByThisApp: false,
        updateState: { status: "idle" },
        providerUpdates: [],
        serverConfig: ServerConfigFixtures.serverConfig({
          environment: {
            serverVersion: "0.0.1",
            capabilities: { serverSelfUpdate: "respawn" },
          },
        }),
      },
    ],
    updateServer: (target) =>
      Effect.sync(() => {
        updated.push(`${target.environmentId} ${target.targetVersion}`);
        return { status: "updated" } as const;
      }),
  });

const withFleet = (updated: Array<string>) =>
  Effect.provide(
    LayersFixtures.makeTestWith(
      { url: "/" },
      UpdateEverything.layerFor(behindFleet(updated), DesktopHost.layerUnavailable),
    ),
  );

const freshStorage = Effect.acquireRelease(
  Effect.sync(() => window.localStorage.removeItem(KEY)),
  () => Effect.sync(() => window.localStorage.removeItem(KEY)),
);

it.effect("a server behind this client is offered an update, which Update all runs", () => {
  const updated: Array<string> = [];
  return Effect.gen(function* () {
    yield* freshStorage;
    const play = yield* HtmlPlay.make(Harness, {});
    yield* play.expect(Locator.text("Update available for 1 machine")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Update all" }));
    yield* play.expect(Locator.text("Studio updated")).toExist();
    assert.deepStrictEqual(updated, [`studio ${CLIENT_VERSION}`]);
    // Caught up, so there is nothing left to offer.
    yield* play.expect(Locator.text("Update available for 1 machine")).toBeAbsent();
  }).pipe(Effect.scoped, withFleet(updated));
});

it.effect("dismissing the notice is kept in apps/web's version-mismatch dismissals", () =>
  Effect.gen(function* () {
    yield* freshStorage;
    const play = yield* HtmlPlay.make(Harness, {});
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss update notice" }));
    yield* play.expect(Locator.text("Update available for 1 machine")).toBeAbsent();
    assert.deepStrictEqual(JSON.parse(window.localStorage.getItem(KEY) ?? "null"), {
      keys: [`studio:${CLIENT_VERSION}:0.0.1`],
    });
  }).pipe(Effect.scoped, withFleet([])),
);

it.effect("a mismatch apps/web saw dismissed is not offered again", () =>
  Effect.gen(function* () {
    yield* freshStorage;
    window.localStorage.setItem(KEY, JSON.stringify({ keys: [`studio:${CLIENT_VERSION}:0.0.1`] }));
    const play = yield* HtmlPlay.make(Harness, {});
    yield* play.expect(Locator.text("Update available for 1 machine")).toBeAbsent();
  }).pipe(Effect.scoped, withFleet([])),
);
