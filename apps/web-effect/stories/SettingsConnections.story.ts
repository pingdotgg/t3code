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
import { CLIENT_VERSION } from "../src/components/settings/connections/ServerUpdate.ts";
import { DesktopBridgeRef } from "../src/lib/desktop.ts";
import * as DesktopConnection from "../src/services/connection/desktop.ts";
import { DEFAULT_CAPABILITIES, makePlayApp, PlayDevice, PlayServers } from "../testkit/PlayApp.ts";
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";

const connectionsApp = Layer.mergeAll(
  makePlayApp({
    url: "/settings/connections",
    primary: { capabilities: { ...DEFAULT_CAPABILITIES, peerLinks: true } },
    saved: [
      { environmentId: EnvironmentId.make("alpha"), label: "Alpha box" },
      { environmentId: EnvironmentId.make("zeta"), label: "Zeta box" },
    ],
  }),
  TestGlobalEvents.layer,
);

it.effect(
  "the environments map ignores modified arrow and space chords (#49418), and a pinned machine lists first (#49354)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const browser = HtmlLocator.role("button", { name: "This browser" });
      for (const modifier of [{ ctrl: true }, { alt: true }, { meta: true }]) {
        yield* play.keydown(browser, "ArrowRight", modifier);
        yield* play.expectIgnored();
        yield* play.keydown(browser, " ", modifier);
        yield* play.expectIgnored();
      }
      yield* play.expect(browser).toHaveAttribute("tabindex", "0");
      yield* play.keydown(browser, "ArrowRight");
      yield* play.expect(browser).toHaveAttribute("tabindex", "-1");

      yield* play.click(HtmlLocator.role("button", { name: "List" }));
      yield* play.expect(Locator.text("Pinned", { exact: false })).toHaveCount(0);
      yield* play.click(HtmlLocator.role("button", { name: "Pin Zeta box" }));
      yield* play.expect(Locator.text("Pinned", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Unpin Zeta box" })).toExist();
      const rows = play.root
        .all(Locator.tag("h3"))
        .map(Locator.textOf)
        .filter((text) => text === "Alpha box" || text === "Zeta box");
      assert.deepStrictEqual(rows, ["Zeta box", "Alpha box"]);
    }).pipe(Effect.provide(connectionsApp)),
);

it.effect(
  "this machine lists with the saved ones and renames from its row, as apps/web (#70959)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "List" }));
      const rows = () =>
        play.root
          .all(Locator.tag("h3"))
          .map(Locator.textOf)
          .filter((text) => ["Local", "Alpha box", "Zeta box"].includes(text));
      assert.deepStrictEqual(rows(), ["Local", "Alpha box", "Zeta box"]);
      yield* play.click(HtmlLocator.role("button", { name: "More actions for this machine" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Rename…" }));
      yield* play.expect(Locator.text("Rename environment")).toExist();
    }).pipe(Effect.provide(connectionsApp)),
);

it.effect("a machine is linked by address and pairing code, then forgotten", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const connections = (yield* PlayServers).primary.connections;
    yield* play.click(HtmlLocator.role("button", { name: "List" }));
    yield* play.click(HtmlLocator.role("button", { name: "Link an environment" }));
    yield* play.type(HtmlLocator.label("Address"), "https://peer.example.com");
    yield* play.type(HtmlLocator.label("Pairing code"), "abc");
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "dialog-footer"),
        Locator.text("Link", { exact: false }),
      ),
    );
    const forget = HtmlLocator.role("button", { name: "Forget peer.example.com" });
    yield* play.click(forget);
    yield* play.expect(forget).toHaveCount(0);
    assert.deepStrictEqual(
      connections.links.map(({ url, pairingCode }) => [url, pairingCode]),
      [["https://peer.example.com", "abc"]],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/connections",
          primary: { capabilities: { ...DEFAULT_CAPABILITIES, peerLinks: true } },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("a release the server already refused is not offered as an update, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "List" }));
    yield* play.expect(Locator.text("Behind box", { exact: false })).toExist();
    const refused = HtmlLocator.role("button", { name: "Its launcher is too old" });
    yield* play.expect(refused).toExist();
    yield* play.expect(refused).toHaveAttribute("disabled", "");
    yield* play
      .expect(HtmlLocator.role("button", { name: "Update for Behind box server" }))
      .toHaveCount(0);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/connections",
          saved: [
            {
              environmentId: EnvironmentId.make("behind"),
              label: "Behind box",
              transport: (host) => {
                host.serverConfig = {
                  ...host.serverConfig,
                  environment: {
                    ...host.serverConfig.environment,
                    serverVersion: "0.0.1",
                    capabilities: { ...DEFAULT_CAPABILITIES, serverSelfUpdate: "respawn" },
                  },
                  refusedUpdates: [
                    { targetVersion: CLIENT_VERSION, reason: "Its launcher is too old" },
                  ],
                };
              },
            },
          ],
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

const BEHIND = EnvironmentId.make("behind");
const behindBoxApp = Layer.mergeAll(
  makePlayApp({
    url: "/settings/connections",
    saved: [
      {
        environmentId: BEHIND,
        label: "Behind box",
        transport: (host) => {
          host.serverConfig = {
            ...host.serverConfig,
            environment: {
              ...host.serverConfig.environment,
              serverVersion: "0.0.1",
              capabilities: { ...DEFAULT_CAPABILITIES, serverSelfUpdate: "respawn" },
            },
          };
        },
      },
    ],
  }),
  TestGlobalEvents.layer,
);

const failedUpdateNotice = Locator.text("Could not update Behind box server", { exact: false });

/** Updates Behind box from Settings, fails, and opens its thread, whose composer reports it. */
const failUpdateThenOpenThread = Effect.fn("failUpdateThenOpenThread")(function* (
  reason: string,
  options: { readonly refuse?: boolean } = {},
) {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  const router = yield* Router.Router;
  const server = (yield* PlayServers).get(BEHIND);
  server.serverUpdates.failNextUpdate(reason, options);
  yield* play.click(HtmlLocator.role("button", { name: "List" }));
  yield* play.click(HtmlLocator.role("button", { name: "Update for Behind box server" }));
  yield* router.navigate(`/${BEHIND}/thread-1`);
  yield* play.expect(failedUpdateNotice).toExist();
  yield* play.expect(Locator.text(reason, { exact: false })).toExist();
  return { play, server };
});

it.effect(
  "a failed server update's composer notice offers Retry, which updates it, as apps/web",
  () =>
    Effect.gen(function* () {
      const { play, server } = yield* failUpdateThenOpenThread("The disk is full.");
      yield* play.click(HtmlLocator.role("button", { name: "Retry" }));
      yield* play.expect(failedUpdateNotice).toBeAbsent();
      assert.strictEqual(server.host.serverConfig.environment.serverVersion, CLIENT_VERSION);
    }).pipe(Effect.provide(behindBoxApp)),
);

it.effect("a failed update to a release the server refused offers no Retry, as apps/web", () =>
  Effect.gen(function* () {
    const reason = "Its launcher is too old.";
    const { play } = yield* failUpdateThenOpenThread(reason, { refuse: true });
    yield* play.expect(HtmlLocator.role("button", { name: "Retry" })).toHaveCount(0);
    // The reason is the notice's description; no action repeats it.
    yield* play
      .expect(
        Locator.inside(
          Locator.attr("data-slot", "composer-banner"),
          Locator.text(reason, { exact: false }),
        ),
      )
      .toHaveCount(1);
  }).pipe(Effect.provide(behindBoxApp)),
);

it.effect("a disconnected machine's version reads as last known, as apps/web (#67360)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const { host } = (yield* PlayServers).get(BEHIND);
    yield* play.click(HtmlLocator.role("button", { name: "List" }));
    yield* play.expect(Locator.text("Connected · 0.0.1", { exact: false })).toExist();

    host.endpointBehavior().failSocketOpen = true;
    host.dropSockets();
    yield* play.expect(Locator.text("Last known host version 0.0.1", { exact: false })).toExist();
    yield* play.expect(Locator.text("· 0.0.1", { exact: false })).toHaveCount(0);
  }).pipe(Effect.provide(behindBoxApp)),
);

it.effect("a pairing link pasted into the code field fills both fields, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Add environment" }));
    const code = HtmlLocator.label("Pairing code");
    yield* play.type(code, "https://host.example.ts.net:8443/pair#token=other-pairing-code");
    yield* play.expect(HtmlLocator.label("Host")).toHaveValue("https://host.example.ts.net:8443");
    yield* play.expect(code).toHaveValue("other-pairing-code");
    yield* play.type(code, "replacement-code");
    yield* play.expect(code).toHaveValue("replacement-code");
  }).pipe(Effect.provide(connectionsApp)),
);

it.effect(
  "an SSH host that fails to connect shows no Electron IPC text, as apps/web (#69509)",
  () =>
    Effect.gen(function* () {
      // The desktop's own SSH gateway, over the faked bridge, is what reads its IPC errors.
      const bridge = yield* DesktopBridgeRef;
      const gateway = yield* DesktopConnection.makeSshEnvironmentGateway(bridge!);
      (yield* PlayDevice).ssh.setProvisionHandler(gateway.provision);
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Add environment" }));
      yield* play.click(HtmlLocator.role("button", { name: /^SSH/ }));
      yield* play.type(HtmlLocator.label("SSH host or alias"), "devbox");
      yield* play.keydown(HtmlLocator.label("Port"), "Enter");
      yield* play
        .expect(
          Locator.text("Could not prepare the SSH environment: Permission denied (publickey).", {
            exact: false,
          }),
        )
        .toExist();
      yield* play
        .expect(Locator.text("Error invoking remote method", { exact: false }))
        .toHaveCount(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/connections",
            desktop: {
              ...DESKTOP_WINDOW,
              discoverSshHosts: async () => [],
              ensureSshEnvironment: () =>
                Promise.reject(
                  new Error(
                    "Error invoking remote method 'desktop:ensure-ssh-environment': SshCommandError: Permission denied (publickey).",
                  ),
                ),
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
