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
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { makePlayApp, type PlayHost, PlayServers } from "../testkit/PlayApp.ts";
import { clientSession, connectDevice, connectRequest } from "../testkit/server/Access.ts";
import * as DateTime from "effect/DateTime";

const settingsApp = (url: string) => Layer.mergeAll(makePlayApp({ url }), TestGlobalEvents.layer);

it.effect(
  "agent browser access saves on the server, and a custom search engine needs a URL with %s",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const toggle = (checked: boolean) =>
        HtmlLocator.role("switch", { name: "Agent browser access", checked });
      yield* play.click(toggle(true));
      yield* play.expect(toggle(false)).toExist();
      assert.isFalse(host.serverConfig.settings.enableAgentBrowserAccess);

      const engine = HtmlLocator.role("combobox", { name: "Search engine" });
      const hint = Locator.text("Enter an http or https URL containing %s.", { exact: false });
      yield* play.expect(engine).toHaveText("DuckDuckGo");
      yield* play.click(engine);
      yield* play.click(HtmlLocator.role("option", { name: "Custom" }));
      yield* play.expect(hint).toExist();
      yield* play.type(HtmlLocator.label("Custom search URL"), "https://example.com/?q=%s");
      // The hint follows the saved URL, not the one being typed.
      yield* play.expect(hint).toExist();
      yield* play.keydown(HtmlLocator.label("Custom search URL"), "Enter");
      yield* play.expect(hint).toHaveCount(0);
    }).pipe(Effect.provide(settingsApp("/settings/browser"))),
);

it.effect(
  "access creates a read-only pairing link whose code shows to copy by hand, and revokes the other clients",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(Locator.text("Authorized clients"));
      yield* play.expect(Locator.text("Living room iPad")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* play.click(
        Locator.inside(Locator.attr("data-slot", "dialog-panel"), Locator.text("Read only")),
      );
      yield* play.type(HtmlLocator.label("Client label (optional)"), "Phone");
      yield* play.click(
        Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Create link")),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Show code" }));
      yield* play
        .expect(
          Locator.text(
            "Clipboard copy is unavailable here. Manually copy this code into another client.",
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Done" }));
      yield* play.expect(Locator.text("Phone")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Revoke others" }));
      // apps/web asks first, saying what is signed out.
      const confirm = HtmlLocator.role("alertdialog");
      yield* play
        .expect(
          Locator.inside(
            confirm,
            Locator.text("This signs every other client out of", { exact: false }),
          ),
        )
        .toExist();
      assert.lengthOf((yield* PlayServers).primary.access.othersRevokes, 0);
      yield* play.click(
        Locator.inside(confirm, HtmlLocator.role("button", { name: "Revoke others" })),
      );
      yield* play.expect(Locator.text("Living room iPad")).toHaveCount(0);
      // Only the server's answer, how many it revoked, brings the toast.
      yield* play.expect(Locator.text("Revoked 1 other client")).toExist();
      const access = (yield* PlayServers).primary.access;
      assert.lengthOf(access.othersRevokes, 1);
      assert.deepStrictEqual(
        access.current().clientSessions.map((session) => session.client.label ?? null),
        [null],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/access",
            primary: {
              origin: "http://127.0.0.1:3773",
              access: { clients: [clientSession("ipad", "Living room iPad")] },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("while broadcasting, other clients' names are hidden and can't be revoked", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(Locator.text("Authorized clients"));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Revoke Living room iPad" }))
      .toBeDisabled();
    yield* play
      .expect(
        Locator.inside(Locator.attr("data-broadcast-private"), Locator.text("Living room iPad")),
      )
      .toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/access",
          storage: { local: { "t3code:client-settings:v1": `{"broadcastMode":true}` } },
          primary: { access: { clients: [clientSession("ipad", "Living room iPad")] } },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

const BUILD_BOX = EnvironmentId.make("env-build-box");
const OLD_LAPTOP = EnvironmentId.make("env-old-laptop");
const IPAD_KEY = "ipad-key";

/** The iPad signed in to two machines with one device key, and an old laptop that's offline. */
const clientsApp = layerApp([
  {
    environmentId: BUILD_BOX,
    label: "Build box",
    access: {
      clients: [
        clientSession("ipad-build", "Living room iPad", {
          proofKeyThumbprint: IPAD_KEY,
          method: "dpop-access-token",
        }),
      ],
    },
  },
  {
    environmentId: OLD_LAPTOP,
    label: "Old laptop",
    transport: (host) => host.setWebSocketTicketFault({ status: 503 }),
  },
]);

function layerApp(saved: ReadonlyArray<PlayHost>) {
  return Layer.mergeAll(
    makePlayApp({
      url: "/settings/access",
      primary: {
        access: {
          clients: [
            clientSession("ipad-local", "Living room iPad", {
              proofKeyThumbprint: IPAD_KEY,
              method: "dpop-access-token",
              connected: false,
            }),
            clientSession("kiosk", "Lobby kiosk"),
          ],
        },
      },
      saved,
    }),
    TestGlobalEvents.layer,
  );
}

const openClients = (play: Pick<HtmlPlay.HtmlPlay<unknown, unknown, unknown>, "click">) =>
  play.click(Locator.inside(Locator.attr("aria-label", "Show access by"), Locator.text("Clients")));

it.effect(
  "the clients view lists each client once across the environments, and names the offline one",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* openClients(play);
      const table = HtmlLocator.role("table", { name: "Clients on every environment" });
      yield* play.expect(Locator.inside(table, Locator.text("Build box"))).toExist();
      // One device key is one row, whichever machines know it.
      yield* play
        .expect(Locator.inside(table, Locator.text("Living room iPad", { exact: true })))
        .toHaveCount(1);
      yield* play.expect(Locator.inside(table, Locator.text("Lobby kiosk"))).toExist();
      // An offline machine gets no column, only the note.
      yield* play.expect(Locator.inside(table, Locator.text("Old laptop"))).toHaveCount(0);
      yield* play.expect(Locator.text("Not shown while offline: Old laptop")).toExist();
    }).pipe(Effect.provide(clientsApp)),
);

it.effect(
  "a client's details say what each environment knows, and revoking it there writes to each",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* openClients(play);
      yield* play.click(HtmlLocator.role("button", { name: "Living room iPad" }));
      const dialog = HtmlLocator.role("dialog", { name: "Living room iPad" });
      yield* play.expect(Locator.inside(dialog, Locator.text("Local"))).toExist();
      yield* play.expect(Locator.inside(dialog, Locator.text("Build box"))).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Revoke on 2 environments" }));
      yield* play.expect(Locator.text("Revoke Living room iPad on 2 environments?")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Revoke on 2" }));
      yield* play.expect(dialog).toHaveCount(0);
      const servers = yield* PlayServers;
      assert.lengthOf(servers.primary.access.deviceRevokes, 1);
      assert.lengthOf(servers.get(BUILD_BOX).access.deviceRevokes, 1);
      yield* play.expect(Locator.text("Living room iPad", { exact: true })).toHaveCount(0);
    }).pipe(Effect.provide(clientsApp)),
);

it.effect(
  "the clients view follows each environment live, so a device let in elsewhere shows",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* openClients(play);
      const table = HtmlLocator.role("table", { name: "Clients on every environment" });
      yield* play.expect(Locator.inside(table, Locator.text("Lobby kiosk"))).toExist();
      yield* play.expect(Locator.inside(table, Locator.text("Hall phone"))).toHaveCount(0);
      // Another client approves a device on the build box; nothing here asks again.
      yield* (yield* PlayServers)
        .get(BUILD_BOX)
        .access.connect(connectDevice("hall-phone-key", "Hall phone", "2026-11-28T00:00:00Z"));
      yield* play.expect(Locator.inside(table, Locator.text("Hall phone"))).toExist();
    }).pipe(Effect.provide(clientsApp)),
);

it.effect("a session without a device key is revoked on its own environment", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* openClients(play);
    yield* play.click(HtmlLocator.role("button", { name: "Lobby kiosk" }));
    yield* play.click(HtmlLocator.role("button", { name: "Revoke on Local" }));
    yield* play.expect(Locator.text("Revoke this session on Local?")).toExist();
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("alertdialog"),
        HtmlLocator.role("button", { name: "Revoke" }),
      ),
    );
    yield* play.expect(Locator.text("Lobby kiosk")).toHaveCount(0);
    const servers = yield* PlayServers;
    assert.lengthOf(servers.primary.access.clientRevokes, 1);
  }).pipe(Effect.provide(clientsApp)),
);

it.effect(
  "another T3 Connect device's approval is something left for Revoke others to revoke",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(Locator.text("Authorized clients"));
      yield* play.click(HtmlLocator.role("button", { name: "Revoke others" }));
      yield* play.click(
        Locator.inside(
          HtmlLocator.role("alertdialog"),
          HtmlLocator.role("button", { name: "Revoke others" }),
        ),
      );
      yield* play.expect(Locator.text("Revoked 1 other client")).toExist();
      assert.lengthOf((yield* PlayServers).primary.access.othersRevokes, 1);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/access",
            primary: {
              access: {
                connectDevices: [connectDevice("phone-key", "Phone", "2026-11-28T00:00:00Z")],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "revoking a T3 Connect device on one environment asks first, and can turn on approval before it revokes",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const devices = Locator.attr("id", "connect-devices");
      yield* play.click(Locator.inside(devices, HtmlLocator.role("button", { name: "Revoke" })));
      const confirm = HtmlLocator.role("alertdialog", { name: "Revoke Phone on Local?" });
      yield* play
        .expect(
          Locator.inside(
            confirm,
            HtmlLocator.role("checkbox", {
              name: "Require approval for new devices",
              checked: true,
            }),
          ),
        )
        .toExist();
      const { host, access } = (yield* PlayServers).primary;
      assert.lengthOf(access.deviceRevokes, 0);
      yield* play.click(Locator.inside(confirm, HtmlLocator.role("button", { name: "Revoke" })));
      yield* play.expect(confirm).toHaveCount(0);
      assert.isTrue(host.serverConfig.settings.requireConnectDeviceApproval);
      assert.lengthOf(access.deviceRevokes, 1);
      yield* play.expect(Locator.inside(devices, Locator.text("Phone"))).toHaveCount(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/access",
            primary: {
              access: {
                connectDevices: [connectDevice("phone-key", "Phone", "2026-11-28T00:00:00Z")],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("an environment whose access read failed offers Try again, which reads it again", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* openClients(play);
    const unread = Locator.text("Couldn't check who has access");
    yield* play.expect(unread).toExist();
    const table = HtmlLocator.role("table", { name: "Clients on every environment" });
    yield* play.expect(Locator.inside(table, Locator.text("CI runner"))).toHaveCount(0);
    yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
    yield* play.expect(unread).toHaveCount(0);
    yield* play.expect(Locator.inside(table, Locator.text("CI runner"))).toExist();
  }).pipe(
    Effect.provide(
      layerApp([
        {
          environmentId: BUILD_BOX,
          label: "Build box",
          access: { readFailures: 1, clients: [clientSession("ci", "CI runner")] },
        },
      ]),
    ),
  ),
);

it.effect("a device waiting for approval opens its environment, where it can be approved", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* openClients(play);
    yield* play.click(HtmlLocator.role("button", { name: "Hall phone" }));
    yield* play.expect(Locator.text("Waiting for approval · ", { exact: false })).toExist();
    yield* play.expect(Locator.text("XYZ-789")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Approve" })).toExist();
    yield* play.expect(HtmlLocator.role("dialog", { name: "Hall phone" })).toHaveCount(0);
  }).pipe(
    Effect.provide(
      layerApp([
        {
          environmentId: BUILD_BOX,
          label: "Build box",
          access: { pairingLinks: [connectRequest("request-1", "Hall phone", "XYZ-789")] },
        },
      ]),
    ),
  ),
);

it.effect(
  "an environment that stops answering keeps its place on an open client's page, as Unknown",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* openClients(play);
      yield* play.click(HtmlLocator.role("button", { name: "Living room iPad" }));
      const dialog = HtmlLocator.role("dialog", { name: "Living room iPad" });
      yield* play.expect(Locator.inside(dialog, Locator.text("Build box"))).toExist();
      yield* play.expect(Locator.inside(dialog, Locator.text("Unknown"))).toHaveCount(0);
      const { host } = (yield* PlayServers).get(BUILD_BOX);
      host.setWebSocketTicketFault({ status: 503 });
      for (const socket of host.sockets) socket.serverClose();
      // The iPad may still have access there, so its place stays, marked unknown.
      yield* play.expect(Locator.inside(dialog, Locator.text("Unknown"))).toExist();
      yield* play.expect(Locator.inside(dialog, Locator.text("Build box"))).toExist();
    }).pipe(Effect.provide(clientsApp)),
);

it.effect("a pairing link's expiry is read against the server's clock", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(Locator.text("Authorized clients"));
    yield* play.expect(Locator.text("Old phone")).toExist();
    // The server runs ahead of this browser: by its clock two hours are left, not a year.
    yield* play.expect(Locator.text("Expires in 2h")).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/access",
          primary: {
            serverConfig: { serverTime: "2026-12-28T00:00:00.000Z" },
            access: {
              pairingLinks: [
                {
                  id: "link-old-phone",
                  scopes: [],
                  subject: "pairing",
                  label: "Old phone",
                  createdAt: DateTime.makeUnsafe("2026-12-27T00:00:00.000Z"),
                  expiresAt: DateTime.makeUnsafe("2026-12-28T02:00:00.000Z"),
                },
              ],
            },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);
