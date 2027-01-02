import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { RevealSettingsTarget } from "../src/components/SettingsView.ts";
import { AppRoute } from "../src/routes.ts";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthStandardClientScopes,
} from "@t3tools/contracts/auth";
import { EnvironmentId, GuestShareId } from "@t3tools/contracts/baseSchemas";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  DEFAULT_CAPABILITIES,
  makePlayApp,
  type PlayHost,
  PlayServers,
} from "../testkit/PlayApp.ts";
import { clientSession, connectDevice, connectRequest } from "../testkit/server/Access.ts";
import { thread } from "../testkit/FakeServer.ts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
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
      const table = HtmlLocator.role("table", { name: "Clients" });
      yield* play
        .expect(Locator.inside(table, Locator.text("Living room iPad", { exact: false })))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-panel"),
          Locator.text("Read only", { exact: false }),
        ),
      );
      yield* play.type(HtmlLocator.label("Client label (optional)"), "Phone");
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-footer"),
          Locator.text("Create link", { exact: false }),
        ),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Show code" }));
      yield* play
        .expect(
          Locator.text(
            "Clipboard copy is unavailable here. Manually copy this code into another client.",
            { exact: false },
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Done" }));
      // The new link opened on its own page; closed, it is a row of the Clients table.
      const linkPage = HtmlLocator.role("dialog", { name: "Pairing link" });
      yield* play.click(Locator.inside(linkPage, HtmlLocator.role("button", { name: "Close" })));
      yield* play.expect(linkPage).toHaveCount(0);
      yield* play.expect(Locator.inside(table, Locator.text("Phone", { exact: false }))).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Sign out all other clients" }));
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
        Locator.inside(confirm, HtmlLocator.role("button", { name: "Sign out all other clients" })),
      );
      yield* play
        .expect(Locator.inside(table, Locator.text("Living room iPad", { exact: false })))
        .toHaveCount(0);
      // Only the server's answer, how many it revoked, brings the toast.
      yield* play.expect(Locator.text("Revoked 1 other client", { exact: false })).toExist();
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

it.effect(
  "Create link offers the addresses the server reports when the desktop has none, as apps/web (#67407)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-footer"),
          Locator.text("Create link", { exact: false }),
        ),
      );
      const linkPage = HtmlLocator.role("dialog", { name: "Pairing link" });
      yield* play
        .expect(Locator.inside(linkPage, Locator.text("Reach this machine via", { exact: false })))
        .toExist();
      yield* play
        .expect(
          Locator.inside(linkPage, Locator.text("http://192.168.1.20:3773/pair", { exact: false })),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/access",
            primary: {
              origin: "http://127.0.0.1:3773",
              serverConfig: {
                directEndpoints: [
                  { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773" },
                  { kind: "tailnet", httpBaseUrl: "http://100.64.1.2:3773" },
                ],
              },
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
    yield* play.click(HtmlLocator.role("button", { name: "Living room iPad" }));
    const page = HtmlLocator.role("dialog", { name: "Living room iPad" });
    yield* play.expect(Locator.inside(page, Locator.text("Local", { exact: false }))).toExist();
    yield* play
      .expect(Locator.inside(page, HtmlLocator.role("button", { name: "Revoke on Local" })))
      .toHaveCount(0);
    yield* play
      .expect(
        Locator.inside(
          Locator.attr("data-broadcast-private"),
          Locator.text("Living room iPad", { exact: false }),
        ),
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

function layerApp(saved: ReadonlyArray<PlayHost>, url = "/settings/access") {
  return Layer.mergeAll(
    makePlayApp({
      url,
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

it.effect(
  "the clients view lists each client once across the environments, and names the offline one",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const table = HtmlLocator.role("table", { name: "Clients" });
      yield* play
        .expect(Locator.inside(table, Locator.text("Build box", { exact: false })))
        .toExist();
      // One device key is one row, whichever machines know it.
      yield* play.expect(Locator.inside(table, Locator.text("Living room iPad"))).toHaveCount(1);
      yield* play
        .expect(Locator.inside(table, Locator.text("Lobby kiosk", { exact: false })))
        .toExist();
      // An offline machine gets no column, only the note.
      yield* play
        .expect(Locator.inside(table, Locator.text("Old laptop", { exact: false })))
        .toHaveCount(0);
      yield* play
        .expect(Locator.text("Not shown while offline: Old laptop", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(clientsApp)),
);

it.effect(
  "Sharing & access follows the settings filter: every client on all environments, one environment's own page when picked, as apps/web (#64329)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const table = HtmlLocator.role("table", { name: "Clients" });
      const picker = HtmlLocator.role("combobox", { name: "Environment" });
      yield* play.expect(picker).toHaveText(/All environments/);
      yield* play.expect(table).toExist();
      yield* play.click(picker);
      yield* play.click(HtmlLocator.role("option", { name: /^Build box/ }));
      // One environment's page: its own Clients, not every client's.
      yield* play.expect(picker).toHaveText(/Build box/);
      yield* play
        .expect(Locator.inside(table, Locator.text("Living room iPad", { exact: false })))
        .toExist();
      yield* play
        .expect(Locator.inside(table, Locator.text("Lobby kiosk", { exact: false })))
        .toHaveCount(0);
      yield* play.click(picker);
      yield* play.click(HtmlLocator.role("option", { name: "All environments" }));
      yield* play
        .expect(Locator.inside(table, Locator.text("Lobby kiosk", { exact: false })))
        .toExist();
    }).pipe(Effect.provide(clientsApp)),
);

it.effect(
  "another environment's pairing link offers the addresses it is reached at, as apps/web (#69847)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-footer"),
          Locator.text("Create link", { exact: false }),
        ),
      );
      const linkPage = HtmlLocator.role("dialog", { name: "Pairing link" });
      // The address this client reaches it by comes first; the ones it reports follow.
      yield* play
        .expect(
          Locator.inside(
            linkPage,
            Locator.text("http://env-build-box.test/pair", { exact: false }),
          ),
        )
        .toExist();
      yield* play
        .expect(Locator.inside(linkPage, Locator.text("Tailscale", { exact: false })))
        .toExist();
    }).pipe(
      Effect.provide(
        layerApp(
          [
            {
              environmentId: BUILD_BOX,
              label: "Build box",
              serverConfig: {
                directEndpoints: [{ kind: "tailnet", httpBaseUrl: "http://100.64.0.10:3774" }],
              },
            },
          ],
          "/settings/access?machine=env-build-box",
        ),
      ),
    ),
);

it.effect(
  "all environments sign out other clients on each, and Create link opens the picked environment's dialog, as apps/web (#64329)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      const confirm = HtmlLocator.role("alertdialog");
      yield* play.click(HtmlLocator.role("button", { name: "Sign out all other clients" }));
      yield* play
        .expect(
          Locator.inside(
            confirm,
            Locator.text("Sign out all other clients on 2 environments?", { exact: false }),
          ),
        )
        .toExist();
      yield* play.click(
        Locator.inside(confirm, HtmlLocator.role("button", { name: "Sign out all other clients" })),
      );
      yield* play.expect(confirm).toHaveCount(0);
      assert.lengthOf(servers.primary.access.othersRevokes, 1);
      assert.lengthOf(servers.get(BUILD_BOX).access.othersRevokes, 1);

      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: /Build box/ }));
      yield* play
        .expect(HtmlLocator.role("combobox", { name: "Environment" }))
        .toHaveText(/Build box/);
      yield* play.expect(HtmlLocator.role("dialog", { name: "Create pairing link" })).toExist();
    }).pipe(Effect.provide(clientsApp)),
);

it.effect(
  "all environments open a pairing link on apps/web's page, with its scopes, and revoke it there (#64329)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Kiosk" }));
      const page = HtmlLocator.role("dialog", { name: "Pairing link" });
      yield* play
        .expect(Locator.inside(page, HtmlLocator.role("button", { name: /Pairing link scopes/ })))
        .toExist();
      yield* play
        .expect(Locator.inside(page, Locator.text("Expires in", { exact: false })))
        .toExist();
      yield* play
        .expect(
          Locator.inside(
            page,
            Locator.text("Create a new link to share from this client.", { exact: false }),
          ),
        )
        .toExist();
      yield* play.click(Locator.inside(page, HtmlLocator.role("button", { name: "Revoke Kiosk" })));
      yield* play
        .expect(
          Locator.text("This pairing link has been used, revoked, or has expired.", {
            exact: false,
          }),
        )
        .toExist();
      assert.lengthOf((yield* PlayServers).get(BUILD_BOX).access.current().pairingLinks, 0);
    }).pipe(
      Effect.provide(
        layerApp([
          {
            environmentId: BUILD_BOX,
            label: "Build box",
            access: {
              pairingLinks: [
                {
                  id: "link-kiosk",
                  scopes: AuthStandardClientScopes,
                  subject: "pairing",
                  label: "Kiosk",
                  createdAt: DateTime.makeUnsafe("2026-12-26T00:00:00.000Z"),
                  expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
                },
              ],
            },
          },
        ]),
      ),
    ),
);

it.effect(
  "Sharing & access for an environment that is gone says so, and All environments goes back, as apps/web (#64329)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const table = HtmlLocator.role("table", { name: "Clients" });
      yield* play.expect(Locator.text("This environment is no longer available.")).toExist();
      yield* play.expect(table).toHaveCount(0);
      yield* play.click(HtmlLocator.role("button", { name: "All environments" }));
      yield* play
        .expect(Locator.inside(table, Locator.text("Lobby kiosk", { exact: false })))
        .toExist();
      yield* play.expect(Locator.text("This environment is no longer available.")).toHaveCount(0);
    }).pipe(
      Effect.provide(
        layerApp(
          [{ environmentId: BUILD_BOX, label: "Build box" }],
          "/settings/access?machine=env-gone",
        ),
      ),
    ),
);

it.effect(
  "searching for one environment's access setting from another page opens it there in one step, so Back leaves it, as apps/web (#64329)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* router.navigate("/settings/chat");
      const field = HtmlLocator.role("combobox", { name: "Search settings" });
      yield* play.type(field, "Environment icon");
      yield* play.expect(Locator.text("Environment icon", { exact: false })).toExist();
      yield* play.keydown(field, "Enter");
      yield* play.expect(HtmlLocator.role("combobox", { name: "Environment" })).toHaveText(/Local/);
      assert.match(router.location().url, /^\/settings\/access\?machine=/);
      // The search replaced the page it left, as apps/web's: Back returns to the one before.
      yield* router.back;
      yield* play.expect(HtmlLocator.role("combobox", { name: "Environment" })).toHaveCount(0);
      assert.match(router.location().url, /^\/settings\/general/);
    }).pipe(
      Effect.provide(
        layerApp([{ environmentId: BUILD_BOX, label: "Build box" }], "/settings/general"),
      ),
    ),
);

it.effect(
  "a client's details say what each environment knows, and revoking it there writes to each",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Living room iPad" }));
      const dialog = HtmlLocator.role("dialog", { name: "Living room iPad" });
      yield* play.expect(Locator.inside(dialog, Locator.text("Local", { exact: false }))).toExist();
      yield* play
        .expect(Locator.inside(dialog, Locator.text("Build box", { exact: false })))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Revoke on 2 environments" }));
      yield* play
        .expect(Locator.text("Revoke Living room iPad on 2 environments?", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Revoke on 2" }));
      yield* play.expect(dialog).toHaveCount(0);
      const servers = yield* PlayServers;
      assert.lengthOf(servers.primary.access.deviceRevokes, 1);
      assert.lengthOf(servers.get(BUILD_BOX).access.deviceRevokes, 1);
      yield* play.expect(Locator.text("Living room iPad")).toHaveCount(0);
    }).pipe(Effect.provide(clientsApp)),
);

it.effect(
  "the clients view follows each environment live, so a device let in elsewhere shows",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const table = HtmlLocator.role("table", { name: "Clients" });
      yield* play
        .expect(Locator.inside(table, Locator.text("Lobby kiosk", { exact: false })))
        .toExist();
      yield* play
        .expect(Locator.inside(table, Locator.text("Hall phone", { exact: false })))
        .toHaveCount(0);
      // Another client approves a device on the build box; nothing here asks again.
      yield* (yield* PlayServers)
        .get(BUILD_BOX)
        .access.connect(connectDevice("hall-phone-key", "Hall phone", "2026-11-28T00:00:00Z"));
      yield* play
        .expect(Locator.inside(table, Locator.text("Hall phone", { exact: false })))
        .toExist();
    }).pipe(Effect.provide(clientsApp)),
);

it.effect("a session without a device key is revoked on its own environment", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Lobby kiosk" }));
    yield* play.click(HtmlLocator.role("button", { name: "Revoke on Local" }));
    yield* play.expect(Locator.text("Revoke this session on Local?", { exact: false })).toExist();
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("alertdialog"),
        HtmlLocator.role("button", { name: "Revoke" }),
      ),
    );
    yield* play.expect(Locator.text("Lobby kiosk", { exact: false })).toHaveCount(0);
    const servers = yield* PlayServers;
    assert.lengthOf(servers.primary.access.clientRevokes, 1);
  }).pipe(Effect.provide(clientsApp)),
);

it.effect(
  "another T3 Connect device's approval is something left for Sign out all other clients to revoke",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Sign out all other clients" }));
      yield* play.click(
        Locator.inside(
          HtmlLocator.role("alertdialog"),
          HtmlLocator.role("button", { name: "Sign out all other clients" }),
        ),
      );
      yield* play.expect(Locator.text("Revoked 1 other client", { exact: false })).toExist();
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
      const table = HtmlLocator.role("table", { name: "Clients" });
      // apps/web lists an approved device in the Clients table, revoked from its page.
      yield* play.click(HtmlLocator.role("button", { name: "Phone" }));
      yield* play.click(HtmlLocator.role("button", { name: "Revoke on Local" }));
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
      yield* play
        .expect(Locator.inside(table, Locator.text("Phone", { exact: false })))
        .toHaveCount(0);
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
    const unread = Locator.text("Couldn't check who has access", { exact: false });
    yield* play.expect(unread).toExist();
    const table = HtmlLocator.role("table", { name: "Clients" });
    yield* play
      .expect(Locator.inside(table, Locator.text("CI runner", { exact: false })))
      .toHaveCount(0);
    yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
    yield* play.expect(unread).toHaveCount(0);
    yield* play
      .expect(Locator.inside(table, Locator.text("CI runner", { exact: false })))
      .toExist();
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
    yield* play.click(HtmlLocator.role("button", { name: "Hall phone" }));
    yield* play.expect(Locator.text("Waiting for approval · ", { exact: false })).toExist();
    yield* play.expect(Locator.text("XYZ-789", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Approve" })).toExist();
    yield* play.expect(HtmlLocator.role("dialog", { name: "Hall phone" })).toHaveCount(0);
    // apps/web opens it at the row to approve.
    yield* play.expectMount(RevealSettingsTarget({ targetId: "connect-devices" }));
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
  "on one environment's page, a waiting device's row brings its approve row into view",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Hall phone" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Approve" })).toExist();
      yield* play.expectMount(RevealSettingsTarget({ targetId: "connect-devices" }));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/access",
            primary: {
              access: { pairingLinks: [connectRequest("request-1", "Hall phone", "XYZ-789")] },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "an environment that stops answering keeps its place on an open client's page, as Unknown",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Living room iPad" }));
      const dialog = HtmlLocator.role("dialog", { name: "Living room iPad" });
      yield* play
        .expect(Locator.inside(dialog, Locator.text("Build box", { exact: false })))
        .toExist();
      yield* play
        .expect(Locator.inside(dialog, Locator.text("Unknown", { exact: false })))
        .toHaveCount(0);
      const { host } = (yield* PlayServers).get(BUILD_BOX);
      host.setWebSocketTicketFault({ status: 503 });
      for (const socket of host.sockets) socket.serverClose();
      // The iPad may still have access there, so its place stays, marked unknown.
      yield* play
        .expect(Locator.inside(dialog, Locator.text("Unknown", { exact: false })))
        .toExist();
      yield* play
        .expect(Locator.inside(dialog, Locator.text("Build box", { exact: false })))
        .toExist();
    }).pipe(Effect.provide(clientsApp)),
);

it.effect("a pairing link's expiry is read against the server's clock", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // The server runs ahead of this browser: by its clock two hours are left, not a year.
    yield* play.expect(Locator.text("2h left", { exact: false })).toExist();
    // apps/web: a pairing link is a row of the Clients table, opening its own page.
    yield* play.click(HtmlLocator.role("button", { name: "Old phone" }));
    const page = HtmlLocator.role("dialog", { name: "Pairing link" });
    yield* play
      .expect(Locator.inside(page, Locator.text("Expires in 2h", { exact: false })))
      .toExist();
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

const withPreviewTunnel = (enabled: boolean) => ({
  capabilities: { ...DEFAULT_CAPABILITIES, previewTunnelSetting: true },
  serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, enablePreviewTunnel: enabled } },
});

/** The local machine and a build box, each with the preview tunnel on or off. */
const previewTunnelApp = (local: boolean, buildBox: boolean, url = "/settings/access") =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: withPreviewTunnel(local),
      saved: [{ environmentId: BUILD_BOX, label: "Build box", ...withPreviewTunnel(buildBox) }],
    }),
    TestGlobalEvents.layer,
  );

const settingsSection = Locator.attr("id", "access-settings");
const previewSwitch = (checked: boolean) =>
  Locator.inside(settingsSection, HtmlLocator.role("switch", { name: "Preview tunnel", checked }));

it.effect("a Sharing & access switch changes every environment in scope, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(previewSwitch(true));
    yield* play.expect(previewSwitch(false)).toExist();
    const servers = yield* PlayServers;
    assert.isFalse(servers.primary.host.serverConfig.settings.enablePreviewTunnel);
    assert.isFalse(servers.get(BUILD_BOX).host.serverConfig.settings.enablePreviewTunnel);
  }).pipe(Effect.provide(previewTunnelApp(true, true))),
);

it.effect("a switch whose environments differ says which, and turns it on everywhere", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Mixed · off on Build box", { exact: false })).toExist();
    // Off while they differ, so the first tap turns it on everywhere.
    yield* play.click(previewSwitch(false));
    yield* play.expect(previewSwitch(true)).toExist();
    yield* play.expect(Locator.text("Mixed · off on Build box", { exact: false })).toHaveCount(0);
    const servers = yield* PlayServers;
    assert.isTrue(servers.primary.host.serverConfig.settings.enablePreviewTunnel);
    assert.isTrue(servers.get(BUILD_BOX).host.serverConfig.settings.enablePreviewTunnel);
  }).pipe(Effect.provide(previewTunnelApp(true, false))),
);

const tunnelOn = {
  linked: true,
  cloudUserId: "user_owner",
  relayUrl: "https://relay.example.test",
  relayIssuer: null,
  managedTunnelActive: true,
  publishAgentActivity: false,
} as const;

/** Signed in to T3 Connect, with the managed tunnel on for the local machine and a build box. */
const tunnelsApp = (buildBox: typeof tunnelOn & Record<string, unknown> = tunnelOn) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/settings/access",
      connectAccountId: "user_owner",
      primary: { connect: { link: tunnelOn } },
      saved: [{ environmentId: BUILD_BOX, label: "Build box", connect: { link: buildBox } }],
    }),
    TestGlobalEvents.layer,
  );

const tunnelSwitch = (checked: boolean) =>
  Locator.inside(settingsSection, HtmlLocator.role("switch", { name: "T3 Connect", checked }));

it.effect(
  "turning the tunnel off asks first where it can't be turned on again here, and Cancel keeps it",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      const confirm = HtmlLocator.role("alertdialog", { name: "Turn off the managed tunnel?" });
      yield* play.click(tunnelSwitch(true));
      yield* play
        .expect(
          Locator.inside(
            confirm,
            Locator.text("You can't turn it back on from here for Local, Build box.", {
              exact: false,
            }),
          ),
        )
        .toExist();
      yield* play.click(Locator.inside(confirm, HtmlLocator.role("button", { name: "Cancel" })));
      yield* play.expect(tunnelSwitch(true)).toExist();
      assert.lengthOf(servers.primary.connect.unlinks, 0);
      assert.lengthOf(servers.get(BUILD_BOX).connect.unlinks, 0);

      yield* play.click(tunnelSwitch(true));
      yield* play.click(Locator.inside(confirm, HtmlLocator.role("button", { name: "Turn off" })));
      yield* play.expect(tunnelSwitch(false)).toExist();
      assert.lengthOf(servers.primary.connect.unlinks, 1);
      assert.lengthOf(servers.get(BUILD_BOX).connect.unlinks, 1);
    }).pipe(Effect.provide(tunnelsApp())),
);

it.effect("a tunnel other devices can't get through gets its own row saying how to fix it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const row = Locator.inside(
      settingsSection,
      Locator.text("Tunnel not working", { exact: false }),
    );
    yield* play.expect(row).toHaveCount(1);
    yield* play
      .expect(
        Locator.inside(
          settingsSection,
          Locator.text("Fix: Restart T3 Code on the build box.", { exact: false }),
        ),
      )
      .toExist();
  }).pipe(
    Effect.provide(
      tunnelsApp({
        ...tunnelOn,
        reachability: {
          status: "unreachable",
          checkedAt: "2026-11-28T00:00:00.000Z",
          cause: "connector_not_running",
          reason: "The tunnel connector is not running.",
          hint: null,
          fix: "Restart T3 Code on the build box.",
        },
      }),
    ),
  ),
);

it.effect("searching for a setting the switches change opens them, not one environment's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const field = HtmlLocator.role("combobox", { name: "Search settings" });
    yield* play.type(field, "preview tunnel");
    yield* play.expect(Locator.text("Preview tunnel", { exact: false })).toExist();
    yield* play.keydown(field, "Enter");
    yield* play.expect(previewSwitch(true)).toExist();
  }).pipe(Effect.provide(previewTunnelApp(true, true, "/settings/general"))),
);

it.effect("one environment's own T3 Connect switch asks before turning its tunnel off too", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const servers = yield* PlayServers;
    const toggle = (checked: boolean) =>
      HtmlLocator.role("switch", { name: "Enable T3 Connect", checked });
    const confirm = HtmlLocator.role("alertdialog", { name: "Turn off the managed tunnel?" });
    yield* play.click(toggle(true));
    yield* play
      .expect(
        Locator.inside(
          confirm,
          Locator.text("You can't turn it back on from here for Local.", { exact: false }),
        ),
      )
      .toExist();
    yield* play.click(Locator.inside(confirm, HtmlLocator.role("button", { name: "Cancel" })));
    yield* play.expect(toggle(true)).toExist();
    assert.lengthOf(servers.primary.connect.unlinks, 0);

    yield* play.click(toggle(true));
    yield* play.click(Locator.inside(confirm, HtmlLocator.role("button", { name: "Turn off" })));
    // This session can't link, so only the host can turn it on again.
    yield* play
      .expect(Locator.text("Run `t3 connect link` on the host", { exact: false }))
      .toExist();
    assert.lengthOf(servers.primary.connect.unlinks, 1);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/access",
          connectAccountId: "user_owner",
          primary: { connect: { link: tunnelOn } },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("a save that failed on one environment offers Try again, which saves it there", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const servers = yield* PlayServers;
    servers.get(BUILD_BOX).settings.failWrites(1);
    yield* play.click(previewSwitch(true));
    // A closed toast stays in the DOM, ending, until its exit plays.
    const toast = Locator.and(
      Locator.attr("data-slot", "toast"),
      Locator.not(Locator.attr("data-ending-style", "")),
    );
    yield* play.expect(toast).toHaveText(/Not saved on 1 environment/);
    assert.isFalse(servers.primary.host.serverConfig.settings.enablePreviewTunnel);
    assert.isTrue(servers.get(BUILD_BOX).host.serverConfig.settings.enablePreviewTunnel);
    yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
    yield* play.expect(previewSwitch(false)).toExist();
    assert.isFalse(servers.get(BUILD_BOX).host.serverConfig.settings.enablePreviewTunnel);
    yield* play.expect(toast).toHaveCount(0);
  }).pipe(Effect.provide(previewTunnelApp(true, true))),
);

it.effect("a newer change to a switch closes an older save's Try again, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const servers = yield* PlayServers;
    servers.get(BUILD_BOX).settings.failWrites(1);
    yield* play.click(previewSwitch(true));
    const toast = Locator.and(
      Locator.attr("data-slot", "toast"),
      Locator.not(Locator.attr("data-ending-style", "")),
    );
    yield* play.expect(toast).toHaveText(/Not saved on 1 environment/);
    // Mixed now, so this tap turns it on everywhere; the old Try again would turn it off again.
    yield* play.click(previewSwitch(false));
    yield* play.expect(previewSwitch(true)).toExist();
    yield* play.expect(toast).toHaveCount(0);
    assert.isTrue(servers.get(BUILD_BOX).host.serverConfig.settings.enablePreviewTunnel);
  }).pipe(Effect.provide(previewTunnelApp(true, true))),
);

it.effect(
  "a failed save's Try again still saves it after the user leaves Settings, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const servers = yield* PlayServers;
      servers.get(BUILD_BOX).settings.failWrites(1);
      yield* play.click(previewSwitch(true));
      const toast = Locator.and(
        Locator.attr("data-slot", "toast"),
        Locator.not(Locator.attr("data-ending-style", "")),
      );
      yield* play.expect(toast).toHaveText(/Not saved on 1 environment/);
      yield* router.navigate("/");
      yield* play.expect(settingsSection).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
      yield* play.expect(toast).toHaveCount(0);
      yield* router.navigate("/settings/access");
      yield* play.expect(previewSwitch(false)).toExist();
      assert.isFalse(servers.get(BUILD_BOX).host.serverConfig.settings.enablePreviewTunnel);
    }).pipe(Effect.provide(previewTunnelApp(true, true))),
);

it.effect("a switch still saving after a moment shows a spinner, and is busy until it saves", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const servers = yield* PlayServers;
    const spinner = Locator.inside(
      settingsSection,
      HtmlLocator.role("status", { name: "Loading" }),
    );
    const busy = Locator.inside(settingsSection, Locator.attr("aria-busy", "true"));
    servers.primary.settings.holdWrites();
    servers.get(BUILD_BOX).settings.holdWrites();
    yield* play.click(previewSwitch(true));
    yield* play.expect(busy).toExist();
    yield* play.expect(spinner).toHaveCount(0);
    yield* TestClock.adjust("500 millis");
    yield* play.expect(spinner).toExist();
    yield* servers.primary.settings.releaseWrite;
    yield* servers.get(BUILD_BOX).settings.releaseWrite;
    yield* play.expect(busy).toHaveCount(0);
    // Once shown, it stays a moment, so it never flashes.
    yield* play.expect(spinner).toExist();
    yield* TestClock.adjust("400 millis");
    yield* play.expect(spinner).toHaveCount(0);
  }).pipe(Effect.provide(previewTunnelApp(true, true))),
);

it.effect("an environment whose T3 Connect link can't be read says so and offers Try again", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const servers = yield* PlayServers;
    const row = Locator.inside(
      settingsSection,
      Locator.text("Couldn't check T3 Connect", { exact: false }),
    );
    // Each read is tried again eight times, a second apart, before it counts as failed.
    yield* TestClock.adjust("8 seconds");
    yield* play.expect(row).toExist();
    yield* play
      .expect(
        Locator.inside(
          settingsSection,
          Locator.text("Could not read environment cloud link state.", { exact: false }),
        ),
      )
      .toExist();
    const reads = servers.get(BUILD_BOX).connect.linkStateReads.length;
    yield* play.click(
      Locator.inside(settingsSection, HtmlLocator.role("button", { name: "Try again" })),
    );
    yield* play
      .expect(Locator.inside(settingsSection, HtmlLocator.role("button", { name: "Checking…" })))
      .toBeDisabled();
    assert.isAbove(servers.get(BUILD_BOX).connect.linkStateReads.length, reads);
    yield* TestClock.adjust("8 seconds");
    yield* play
      .expect(Locator.inside(settingsSection, HtmlLocator.role("button", { name: "Try again" })))
      .toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/access",
          connectAccountId: "user_owner",
          primary: { connect: { link: tunnelOn } },
          saved: [
            { environmentId: BUILD_BOX, label: "Build box", connect: { linkStateFails: true } },
          ],
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

/** Two threads shared by guest link: Sam's, and one whose link nobody has used yet. */
const sharedThreadsApp = (transport?: (host: FakeHost) => void) => {
  const share = (id: string, guestName: string | null) => ({
    record: {
      guestShare: {
        id: GuestShareId.make(id),
        host: "guest.example.test",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2999-01-01T00:00:00.000Z",
        guestName,
        messages: [],
      },
    },
  });
  return Layer.mergeAll(
    makePlayApp({
      url: "/settings/access",
      primary: {
        ...(transport === undefined ? {} : { transport }),
        shell: {
          threads: [
            thread({ id: "thread-1", projectId: "proj-1", title: "Release notes" }),
            thread({ id: "thread-2", projectId: "proj-1", title: "Clamp audit" }),
          ],
        },
        threads: {
          timelines: { "thread-1": share("share-1", "Sam"), "thread-2": share("share-2", null) },
        },
      },
    }),
    TestGlobalEvents.layer,
  );
};

it.effect(
  "Sharing & access lists the threads shared by guest link, and Stop sharing ends that one, as apps/web (#66787)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      const row = (threadId: string) => Locator.attr("id", `shared-thread:${threadId}`);
      yield* play
        .expect(HtmlLocator.role("link", { name: "Release notes" }))
        .toHaveAttribute("href", "/local/thread-1");
      yield* play.expect(Locator.text("Sam is a guest", { exact: false })).toExist();
      yield* play.expect(Locator.text("Guest link active", { exact: false })).toExist();
      // Then when the link ends, as the host reports it.
      yield* play.expect(row("thread-1")).toHaveText(/is a guest · \S/);
      yield* play.click(
        Locator.inside(row("thread-1"), HtmlLocator.role("button", { name: "Stop sharing" })),
      );
      yield* play.expect(HtmlLocator.role("link", { name: "Release notes" })).toBeAbsent();
      yield* play.expect(HtmlLocator.role("link", { name: "Clamp audit" })).toExist();
      assert.isNull(server.threads.projection("thread-1")?.thread.guestShare ?? null);
      assert.strictEqual(
        server.threads.projection("thread-2")?.thread.guestShare?.id,
        GuestShareId.make("share-2"),
      );
    }).pipe(Effect.provide(sharedThreadsApp())),
);

it.effect("a session that can't operate threads sees shared threads but can't stop sharing", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("link", { name: "Release notes" })).toExist();
    yield* play
      .expect(
        Locator.inside(
          Locator.attr("id", "shared-thread:thread-1"),
          HtmlLocator.role("button", { name: "Stop sharing" }),
        ),
      )
      .toHaveAttribute("disabled");
  }).pipe(
    Effect.provide(
      sharedThreadsApp((host) =>
        host.setGrantedScopes(
          AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationOperateScope),
        ),
      ),
    ),
  ),
);

it.effect(
  "with no environment connected, Sharing & access shows no Settings, as apps/web (#66525)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Not shown while offline:", { exact: false })).toExist();
      yield* play
        .expect(
          Locator.text("A change applies to every environment that is connected and allows it."),
        )
        .toHaveCount(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/access",
            hosted: true,
            saved: [
              {
                environmentId: EnvironmentId.make("box-a"),
                label: "Box A",
                transport: (host) => host.setWebSocketTicketFault({ status: 503 }),
              },
              {
                environmentId: EnvironmentId.make("box-b"),
                label: "Box B",
                transport: (host) => host.setWebSocketTicketFault({ status: 503 }),
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "Sharing & access reads this session's access again after a reconnect, as apps/web's session state",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const createLink = HtmlLocator.role("button", { name: "Create link" });
      yield* play.expect(HtmlLocator.role("button", { name: "Permissions" })).toExist();
      yield* play.expect(createLink).toHaveCount(0);
      host.setGrantedScopes(AuthStandardClientScopes);
      host.dropSockets();
      yield* TestClock.adjust("5 seconds");
      yield* play.expect(createLink).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/access",
            primary: {
              transport: (host) =>
                host.setGrantedScopes(
                  AuthStandardClientScopes.filter(
                    (scope) => scope !== AuthAccessReadScope && scope !== AuthAccessWriteScope,
                  ),
                ),
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
