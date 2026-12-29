import { expect, it } from "@effect/vitest";

import type { ClientStoryState } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";

const { Auth, Connection } = Story;

const box = Story.Host.define("env-upgrade-login", {
  label: "Upgrade Login",
  httpBaseUrl: "https://upgrade-login.example.test",
  dpopEnabled: true,
});

const logins = (state: ClientStoryState) =>
  state.host(box).sockets.map(({ headers }) => (headers?.dpop ? "upgrade" : "ticket"));

const client = (name: string, warmWebSocketHost = (_httpBaseUrl: string) => {}) =>
  Story.make({
    name,
    connection: { directWebSocketHeaders: true, warmWebSocketHost },
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  });

it.effect("a T3 Connect socket logs in on its upgrade, and by ticket after one that failed", () =>
  client("upgrade-login")(
    Story.Relay.linkHost(box),
    Story.Client.registerRelay(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),

    Connection.seedServerConfigCache(box),
    Auth.rememberCounts(box),
    Story.Client.reconnect(box),
    Auth.expectCounts(box, {
      descriptorFetchesDelta: 0,
      wsTicketFetchesDelta: 0,
      relayConnectsDelta: 0,
    }),

    Connection.setEndpoint(box, { failSocketOpen: true }),
    Story.Host.dropSockets(box),
    ...Array.from({ length: 20 }, () => Story.advance("1 second")),
    Story.do("the refused upgrade is followed by a ticket", (state) => {
      expect(logins(state).slice(0, 4)).toEqual(["upgrade", "upgrade", "upgrade", "ticket"]);
    }),

    Connection.setEndpoint(box, { failSocketOpen: false }),
    Story.Client.retryNow(box),
    Story.Client.awaitConnected(box, { minGeneration: 3 }),
    Story.Client.reconnect(box),
    Story.do("a working connection is trusted again", (state) => {
      expect(logins(state).at(-1)).toBe("upgrade");
    }),
  ),
);

it.effect("what the host said before this app was updated is read again", () =>
  client("outdated-descriptor")(
    Story.Relay.linkHost(box),
    Story.Client.registerRelay(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),
    Story.do("an older app saved an older host", (state) => {
      const { serverConfig } = state.host(box);
      state.storage.serverConfigCache.set(box.environmentId, {
        ...serverConfig,
        environment: { ...serverConfig.environment, orchestrationProtocolVersion: 1 },
      });
    }),
    Auth.rememberCounts(box),
    Story.Client.reconnect(box),
    Auth.expectCounts(box, { descriptorFetchesDelta: 1, relayConnectsDelta: 0 }),
    Story.do("a stale descriptor requires a ticket", (state) => {
      expect(logins(state).at(-1)).toBe("ticket");
    }),
  ),
);

it.effect("the early connection waits for a login that needs it", () => {
  const warmed: Array<string> = [];
  const forget = Story.do("forget the first login", () => void warmed.splice(0));
  return client("early-connection", (host) => void warmed.push(host))(
    Story.Relay.linkHost(box),
    Story.Client.registerRelay(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),
    forget,
    ...Array.from({ length: 120 }, () => Story.advance("1 minute")),
    Story.do("a renewal has a socket already", () => expect(warmed).toEqual([])),

    Story.Client.remove(box),
    Story.settle(12),
    Story.Client.restart(),
    Story.settle(12),
    Story.Relay.refreshDiscovery(),
    ...Array.from({ length: 20 }, () => Story.advance("1 second")),
    Story.do("a removed computer is left alone", () => expect(warmed).toEqual([])),
  );
});
