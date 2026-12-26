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
import { makePlayApp, type PlayHost, PlayServers } from "../testkit/PlayApp.ts";
import { IOS_ONLY } from "../testkit/server/Devices.ts";

const STUDIO = EnvironmentId.make("studio");
const reachable = { devices: { sshTargets: { "me@mac-mini": { platforms: IOS_ONLY } } } };
const devicesApp = (
  options: { readonly url?: string; readonly saved?: ReadonlyArray<PlayHost> } = {},
) =>
  Layer.mergeAll(
    makePlayApp({
      url: options.url ?? "/settings/devices",
      primary: {
        ...reachable,
        serverConfig: {
          settings: DEFAULT_SERVER_SETTINGS,
        },
      },
      ...(options.saved === undefined ? {} : { saved: options.saved }),
    }),
    TestGlobalEvents.layer,
  );
const saveHost = Locator.inside(
  Locator.attr("data-slot", "dialog-footer"),
  HtmlLocator.role("button", { name: "Save host" }),
);
it.effect(
  "the device hub turns on, and an SSH host saves only once complete and checked, then edits and goes",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(HtmlLocator.role("switch", { name: "Device hub", checked: false }));
      yield* play
        .expect(HtmlLocator.role("switch", { name: "Device hub" }))
        .toHaveAttribute("aria-checked", "true");

      yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Machine over SSH" }));
      yield* play.expect(saveHost).toHaveAttribute("disabled");
      yield* play.expect(Locator.text("Check access before saving", { exact: false })).toExist();
      yield* play.type(HtmlLocator.label("SSH target"), "me@unreachable-mac");
      yield* play.click(HtmlLocator.role("button", { name: "Test connection" }));
      yield* play.expect(Locator.text("1 of 1 failed", { exact: false })).toExist();
      // A new target hasn't been checked yet.
      yield* play.type(HtmlLocator.label("SSH target"), "me@mac-mini");
      yield* play.expect(Locator.text("Check access before saving", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Test connection" }));
      yield* play.expect(Locator.text("Connection checks passed", { exact: false })).toExist();
      yield* play.expect(Locator.text("iOS available", { exact: false })).toExist();
      yield* play.expect(Locator.text("Android unavailable", { exact: false })).toExist();
      yield* play.expect(saveHost).toHaveAttribute("disabled");
      yield* play.type(HtmlLocator.label("Name"), "Mac mini");
      yield* play.click(saveHost);
      yield* play.expect(Locator.text("me@mac-mini", { exact: false })).toExist();
      assert.deepStrictEqual(
        host.serverConfig.settings.deviceHosts.map(({ id, target }) => [id, target]),
        [["mac-mini", "me@mac-mini"]],
      );

      yield* play.click(HtmlLocator.role("button", { name: "Edit Mac mini" }));
      yield* play.type(HtmlLocator.label("Port"), "2222");
      yield* play.click(saveHost);
      assert.strictEqual(host.serverConfig.settings.deviceHosts[0]?.port, 2222);
      yield* play.click(HtmlLocator.role("button", { name: "More" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Remove" }));
      yield* play.expect(Locator.text("Mac mini", { exact: false })).toHaveCount(0);
    }).pipe(Effect.provide(devicesApp())),
);

it.effect("device sources say why they are locked while a project is picked (#60418)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play
      .expect(
        Locator.text("Environment-wide setting. Select All projects to change it.", {
          exact: false,
        }),
      )
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Add source" })).toBeDisabled();
  }).pipe(Effect.provide(devicesApp({ url: "/settings/devices?project=github.com%2Facme%2Fapp" }))),
);

it.effect(
  "with every machine picked, an SSH host is tested from each, saved to each as one row, and a Simlock host takes a token per machine",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Machine over SSH" }));
      yield* play
        .expect(
          Locator.text(
            "Connect from 2 selected environments. Hosts on the same machine are skipped.",
            { exact: false },
          ),
        )
        .toExist();
      yield* play.type(HtmlLocator.label("Name"), "Mac mini");
      yield* play.type(HtmlLocator.label("SSH target"), "me@mac-mini");
      yield* play.click(HtmlLocator.role("button", { name: "Test connection" }));
      // Studio can't reach it; the per-machine list names why.
      yield* play.expect(Locator.text("1 of 2 failed", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
      yield* play.expect(HtmlLocator.label("SSH target")).toBeAbsent();

      // Saved unchecked, it reaches every picked machine.
      yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Machine over SSH" }));
      yield* play.type(HtmlLocator.label("Name"), "Build Mac");
      yield* play.type(HtmlLocator.label("SSH target"), "me@build-mac");
      yield* play.click(saveHost);
      yield* play.expect(Locator.text("me@build-mac", { exact: false })).toHaveCount(1);
      yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Simlock pool" }));
      yield* play.expect(Locator.text("Agent token · Local", { exact: false })).toExist();
      yield* play.type(HtmlLocator.label("Agent token · Studio"), "fake-token-123");
      yield* play.click(saveHost);
      assert.deepStrictEqual(
        [servers.primary, servers.get(STUDIO)].map((server) =>
          server.host.serverConfig.settings.simlockDeviceHosts.map((host) => host.agentToken),
        ),
        [[""], ["fake-token-123"]],
      );
      assert.deepStrictEqual(
        [servers.primary, servers.get(STUDIO)].map((server) =>
          server.host.serverConfig.settings.deviceHosts.map((host) => host.target),
        ),
        [["me@build-mac"], ["me@build-mac"]],
      );
    }).pipe(Effect.provide(devicesApp({ saved: [{ environmentId: STUDIO, label: "Studio" }] }))),
);

it.effect(
  "a new Simlock host starts at the machine's gateway and checks its token; Expo checks its account as it opens",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Simlock pool" }));
      yield* play
        .expect(HtmlLocator.label("Gateway URL"))
        .toHaveValue("https://gateway.example.ts.net:4700");
      yield* play
        .expect(Locator.text("Using this machine's agent-device token (agent).", { exact: false }))
        .toExist();
      yield* play.type(HtmlLocator.label("Agent token"), "fake-token-123");
      yield* play.expect(Locator.text("Accepted as agent.", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));

      yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Expo Simulators" }));
      yield* play
        .expect(
          Locator.text("Signed in as expo-dev with the access token saved here.", { exact: false }),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("combobox", { name: "Expo project" }));
      yield* play.expect(HtmlLocator.role("option", { name: "@expo-dev/demo" })).toExist();
    }).pipe(Effect.provide(devicesApp())),
);

const studioPool = {
  kind: "simlock" as const,
  id: "studio-pool",
  label: "Studio pool",
  gatewayUrl: "https://studio-gateway.example:4700",
  agentToken: "",
  maxLeases: 2,
  maxLeaseMinutes: 60,
};

it.effect(
  "an environment whose policy locks the Simlock pools is left out of a save, and its pool has no actions (#64068)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      yield* play.expect(Locator.text("Studio pool", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Edit Studio pool" })).toHaveCount(0);
      yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Simlock pool" }));
      yield* play.expect(Locator.text("Agent token · Local", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.label("Agent token · Studio")).toHaveCount(0);
      yield* play.type(HtmlLocator.label("Name"), "Lab pool");
      yield* play.click(saveHost);
      yield* play.expect(HtmlLocator.role("button", { name: "Edit Lab pool" })).toExist();
      assert.deepStrictEqual(
        [servers.primary, servers.get(STUDIO)].map((server) =>
          server.host.serverConfig.settings.simlockDeviceHosts.map((host) => host.label),
        ),
        [["Lab pool"], ["Studio pool"]],
      );
    }).pipe(
      Effect.provide(
        devicesApp({
          saved: [
            {
              environmentId: STUDIO,
              label: "Studio",
              serverConfig: {
                settings: { ...DEFAULT_SERVER_SETTINGS, simlockDeviceHosts: [studioPool] },
                managedPolicy: { organization: "Acme", lockedSettings: ["simlockDeviceHosts"] },
              },
            },
          ],
        }),
      ),
    ),
);
