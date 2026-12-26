import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerTelemetryStatus } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type TelemetryTier } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import {
  DEFAULT_CAPABILITIES,
  makePlayApp,
  type PlayHost,
  PlayServers,
} from "../testkit/PlayApp.ts";

const LAPTOP = EnvironmentId.make("laptop");
const APRIL = "2026-04-01T00:00:00.000Z";
const MAY = "2026-05-01T00:00:00.000Z";

/** A host that runs at `tier`, saved at `updatedAt`, with any lock in `status`. */
const telemetryHost = (
  tier: TelemetryTier,
  options: { readonly updatedAt?: string; readonly status?: Partial<ServerTelemetryStatus> } = {},
): Omit<PlayHost, "environmentId"> => ({
  capabilities: { ...DEFAULT_CAPABILITIES, telemetryTiers: true },
  serverConfig: {
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
      telemetry: { effectiveTier: tier, configuredTier: tier, ...options.status },
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      telemetryTier: tier,
      ...(options.updatedAt === undefined ? {} : { telemetryTierUpdatedAt: options.updatedAt }),
    },
  },
});

/** General settings on a device whose saved choice is `device`, with the primary and a laptop. */
const telemetryApp = (options: {
  readonly device: { readonly tier: TelemetryTier; readonly updatedAt?: string };
  readonly primary: Omit<PlayHost, "environmentId">;
  readonly laptop?: Omit<PlayHost, "environmentId">;
}) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/settings/general",
      storage: {
        local: {
          "t3code:client-settings:v1": JSON.stringify({
            telemetryTier: options.device.tier,
            ...(options.device.updatedAt === undefined
              ? {}
              : { telemetryTierUpdatedAt: options.device.updatedAt }),
          }),
        },
      },
      primary: options.primary,
      saved:
        options.laptop === undefined
          ? []
          : [{ environmentId: LAPTOP, label: "Laptop", ...options.laptop }],
    }),
    TestGlobalEvents.layer,
  );

const level = HtmlLocator.role("combobox", { name: "Telemetry level" });

const choose = (play: Pick<HtmlPlay.HtmlPlay<unknown, unknown, unknown>, "click">, tier: string) =>
  Effect.andThen(play.click(level), play.click(HtmlLocator.role("option", { name: tier })));

/** This device's saved choice, as apps/web reads it from the client settings key. */
const deviceChoice = Effect.map(storedLocally, (storage) => {
  const saved = JSON.parse(storage.local?.["t3code:client-settings:v1"] ?? "{}") as {
    readonly telemetryTier?: string;
  };
  return saved.telemetryTier;
});

const tiers = Effect.map(PlayServers, (servers) => ({
  primary: servers.primary.host.serverConfig.settings.telemetryTier,
  laptop: servers.get(LAPTOP).host.serverConfig.settings.telemetryTier,
}));

it.effect("turning telemetry off asks first, then lowers this device and every host", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(level).toHaveText("Full");
    yield* choose(play, "Off");
    yield* play.expect(HtmlLocator.role("alertdialog", { name: "Turn telemetry off?" })).toExist();
    yield* play
      .expect(Locator.text("Applies to: this device, Local, Laptop.", { exact: false }))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Turn off" }));
    yield* play.expect(HtmlLocator.role("alertdialog")).toHaveCount(0);
    yield* play.expect(level).toHaveText("Off");
    assert.strictEqual(yield* deviceChoice, "off");
    assert.deepStrictEqual(yield* tiers, { primary: "off", laptop: "off" });
  }).pipe(
    Effect.provide(
      telemetryApp({
        device: { tier: "full" },
        primary: telemetryHost("full"),
        laptop: telemetryHost("full"),
      }),
    ),
  ),
);

it.effect("a higher level sends more only from the hosts left checked in its review", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(level).toHaveText("Off");
    yield* choose(play, "Minimal");
    yield* play.expect(Locator.text("Also send more from", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("checkbox", { name: "Laptop" }));
    yield* play.click(HtmlLocator.role("button", { name: "Use Minimal" }));
    yield* play.expect(HtmlLocator.role("alertdialog")).toHaveCount(0);
    assert.strictEqual(yield* deviceChoice, "minimal");
    assert.deepStrictEqual(yield* tiers, { primary: "minimal", laptop: "off" });
    // The laptop stays listed under the row, at the level it kept.
    yield* play
      .expect(
        Locator.inside(Locator.attr("id", "telemetry"), Locator.text("Laptop", { exact: false })),
      )
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Apply everywhere" })).toExist();
  }).pipe(
    Effect.provide(
      telemetryApp({
        device: { tier: "off" },
        primary: telemetryHost("off"),
        laptop: telemetryHost("off"),
      }),
    ),
  ),
);

it.effect("a newer Off chosen on this device lowers a host that connects at Full", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(level).toHaveText("Off");
    yield* TestHost.settle;
    const writes = (yield* PlayServers).primary.settings.telemetryWrites;
    assert.deepStrictEqual(writes, [{ tier: "off", updatedAt: MAY, source: "fleet_sync" }]);
    assert.strictEqual(
      (yield* PlayServers).primary.host.serverConfig.settings.telemetryTier,
      "off",
    );
  }).pipe(
    Effect.provide(
      telemetryApp({
        device: { tier: "off", updatedAt: MAY },
        primary: telemetryHost("full", { updatedAt: APRIL }),
      }),
    ),
  ),
);

it.effect("a lock on this computer shows its level and source, and the level cannot change", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(level).toHaveText("Off");
    yield* play.expect(level).toBeDisabled();
    yield* play.expect(Locator.text("Locked by DO_NOT_TRACK.", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      telemetryApp({
        device: { tier: "full" },
        primary: telemetryHost("full", {
          status: { effectiveTier: "off", lockedBy: "environment", lockDetail: "DO_NOT_TRACK" },
        }),
      }),
    ),
  ),
);
