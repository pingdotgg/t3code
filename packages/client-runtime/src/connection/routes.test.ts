import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { irohLocalHost } from "@t3tools/shared/irohUrl";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { mSource } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import { pullRequestRoutingConnectionKey } from "./pullRequestRoutingPermissions.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import {
  canEditRouteAddress,
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabelText,
  credentialConnectionId,
  indirectUploadRoute,
  insertRoute,
  entryWithRoutes,
  mergeLearnedRoutes,
  isDirectUploadConnection,
  isNearbyAddress,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  routesAfterRemoving,
  sendsTokenInClear,
  upsertRoute,
  usableRoutes,
} from "./routes.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function direct(id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Desk",
      connectionId: id,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

const RELAY: ConnectionRoute = {
  target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Desk" }),
  profile: Option.none(),
};
const LAN = direct("lan", "http://192.168.1.10:3773/");
const TAILNET = direct("tailnet", "https://desk.tail1234.ts.net/");
const IROH_ID_A = "aa".repeat(32);
const IROH_ID_B = "bb".repeat(32);
const IROH_RELAY_1 = `iroh://${IROH_ID_A}/?relay=${encodeURIComponent("https://r1.example/")}`;
const IROH_RELAY_2 = `iroh://${IROH_ID_A}/?relay=${encodeURIComponent("https://r2.example/")}`;
const IROH_B = `iroh://${IROH_ID_B}/?relay=${encodeURIComponent("https://r1.example/")}`;
const IROH = direct(`bearer:${ENVIRONMENT_ID}:iroh://${IROH_ID_A}`, IROH_RELAY_1);
const PUBLIC = direct("public", "https://desk.example.com/");

function learned(id: string, httpBaseUrl: string): ConnectionRoute {
  const route = direct(id, httpBaseUrl);
  const profile = Option.getOrThrow(route.profile) as BearerConnectionProfile;
  return {
    target: route.target,
    profile: Option.some(new BearerConnectionProfile({ ...profile, learned: true })),
  };
}

describe("connection routes", () => {
  it("knows which addresses reach the same machine on every network", () => {
    const tailnetIp = direct("ts-ip", "http://100.101.102.103:3773/");
    const profile = Option.getOrThrow(tailnetIp.profile) as BearerConnectionProfile;
    const marked = {
      target: tailnetIp.target,
      profile: Option.some(new BearerConnectionProfile({ ...profile, network: "tailscale" })),
    };
    expect(routeKeepsItsHost(PUBLIC)).toBe(true);
    expect(routeKeepsItsHost(direct("ts-tls", "https://desk.tail1234.ts.net/"))).toBe(true);
    expect(routeKeepsItsHost(direct("lo", "http://127.0.0.1:3773/"))).toBe(true);
    expect(routeKeepsItsHost(IROH)).toBe(true);
    // With Tailscale down, a plain http tailnet address can reach another host:
    // carrier networks use 100.64.0.0/10 too, and nothing proves who answers.
    expect(routeKeepsItsHost(direct("ts", "http://desk.tail1234.ts.net:3773/"))).toBe(false);
    expect(routeKeepsItsHost(marked)).toBe(false);
    expect(routeKeepsItsHost(tailnetIp)).toBe(false);
    expect(routeKeepsItsHost(LAN)).toBe(false);
    expect(routeKeepsItsHost(direct("http", "http://desk.example.com/"))).toBe(false);
    expect(routeKeepsItsHost(RELAY)).toBe(false);
  });

  it("takes large uploads on direct loopback, LAN and Tailscale routes", () => {
    const connection = (route: ConnectionRoute, httpBaseUrl: string) => ({
      target: route.target,
      httpBaseUrl,
    });
    const direct = (httpBaseUrl: string) => isDirectUploadConnection(connection(LAN, httpBaseUrl));
    expect(direct("http://127.0.0.1:3773/")).toBe(true);
    expect(direct("https://desk.tail1234.ts.net/")).toBe(true);
    expect(direct("http://100.101.102.103:3773/")).toBe(true);
    expect(direct("http://192.168.1.10:3773/")).toBe(true);
    expect(direct("http://desk:3773/")).toBe(true);
    expect(direct("https://desk.example.com/")).toBe(false);
    expect(isDirectUploadConnection(connection(LAN, "https://desk.example.com/"), true)).toBe(true);
    // A relay's address says nothing about the path the bytes take.
    expect(isDirectUploadConnection(connection(RELAY, "http://127.0.0.1:3773/"), true)).toBe(false);
    // An iroh forward listens on loopback but traverses a peer/relay path, never direct uploads.
    expect(
      isDirectUploadConnection(
        { target: IROH.target, httpBaseUrl: "http://127.0.0.1:45678/", routeKind: "iroh" },
        true,
      ),
    ).toBe(false);
    expect(
      indirectUploadRoute({
        target: IROH.target,
        httpBaseUrl: "http://127.0.0.1:45678/",
        routeKind: "iroh",
      }),
    ).toBe("other");
    // `t3 iroh connect` gives a browser this address, with no saved route to say it is iroh.
    expect(direct(`http://${irohLocalHost(IROH_ID_A, 45678)}/`)).toBe(false);
    expect(isDirectUploadConnection(null)).toBe(false);
  });

  it("classifies, labels, and ranks iroh routes between tailnet/vpn and public", () => {
    const inBrowser = `http://${irohLocalHost(IROH_ID_A, 45678)}/`;
    expect(connectionRouteKind(direct("cli", inBrowser))).toBe("iroh");
    expect(isNearbyAddress(inBrowser)).toBe(false);
    expect(isNearbyAddress(`iroh://${IROH_ID_A}/`)).toBe(false);
    expect(connectionRouteKind(IROH)).toBe("iroh");
    expect(connectionRouteLabelText(IROH)).toBe("Iroh");
    const vpn = direct("vpn", "http://100.101.102.103:3773/");
    expect(insertRoute([LAN, TAILNET, vpn, PUBLIC, RELAY], IROH)).toEqual([
      LAN,
      TAILNET,
      vpn,
      IROH,
      PUBLIC,
      RELAY,
    ]);
  });

  it("keeps PR routing keys distinct across iroh hosts and stable across relay changes", () => {
    const entryA1: ConnectionCatalogEntry = { ...IROH, enabled: true };
    const entryA2: ConnectionCatalogEntry = {
      ...direct(`bearer:${ENVIRONMENT_ID}:iroh://${IROH_ID_A}`, IROH_RELAY_2),
      enabled: true,
    };
    const entryB: ConnectionCatalogEntry = {
      ...direct(`bearer:${ENVIRONMENT_ID}:iroh://${IROH_ID_B}`, IROH_B),
      enabled: true,
    };
    expect(pullRequestRoutingConnectionKey(entryA1)).not.toBeNull();
    expect(pullRequestRoutingConnectionKey(entryA1)).toBe(pullRequestRoutingConnectionKey(entryA2));
    expect(pullRequestRoutingConnectionKey(entryA1)).not.toBe(
      pullRequestRoutingConnectionKey(entryB),
    );
  });

  it("translates the Tailscale HTTPS label", () => {
    const resolve: M = (encodedMsg, options) => {
      const english = mSource(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    expect(connectionRouteLabelText(TAILNET, resolve)).toBe("[Tailscale HTTPS]");
    expect(
      connectionRouteLabelText(direct("ts", "http://desk.tail1234.ts.net:3773/"), resolve),
    ).toBe("Tailscale");
  });

  it("lets only the typed address be edited, also when it is the first route", () => {
    const entry = entryWithRoutes({ ...LAN, enabled: true } as ConnectionCatalogEntry, [
      LAN,
      learned("tailnet", "https://desk.tail1234.ts.net/"),
    ]);
    expect(canEditRouteAddress(entry, "lan")).toBe(true);
    expect(canEditRouteAddress(entry, "tailnet")).toBe(false);
    expect(canEditRouteAddress(entryWithRoutes(entry, [LAN, RELAY]), "lan")).toBe(false);
  });

  it("places a new route after faster kinds and ahead of T3 Connect", () => {
    expect(insertRoute([RELAY], LAN)).toEqual([LAN, RELAY]);
    expect(insertRoute([LAN, RELAY], TAILNET)).toEqual([LAN, TAILNET, RELAY]);
    expect(insertRoute([TAILNET], LAN)).toEqual([LAN, TAILNET]);
    expect(insertRoute([LAN, TAILNET], RELAY)).toEqual([LAN, TAILNET, RELAY]);
    const nas = direct("nas", "http://nas.lan:3773/");
    expect(insertRoute([TAILNET], nas)).toEqual([nas, TAILNET]);
  });

  it("puts a newly paired route ahead of saved routes of the same kind", () => {
    const pasted = direct("lan-2", "http://192.168.1.11:3773/");
    expect(upsertRoute([LAN, TAILNET], pasted)).toEqual([pasted, LAN, TAILNET]);
  });
});

describe("learned routes", () => {
  const relayOnly: ConnectionCatalogEntry = {
    target: RELAY.target,
    profile: RELAY.profile,
    enabled: true,
  };
  const ids = (routes: ReadonlyArray<ConnectionRoute> | null) =>
    routes?.map((route) => connectionRouteId(route.target)) ?? null;
  const profileOf = (route: ConnectionRoute) => Option.getOrThrow(route.profile);

  it("learns a LAN address over T3 Connect, ahead of it, using the T3 Connect credential", () => {
    const routes = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    });
    expect(ids(routes)).toEqual([`learned:${ENVIRONMENT_ID}:http://192.168.1.10:3773`, "relay"]);
    expect(profileOf(routes![0]!)).toMatchObject({
      learned: true,
      authorization: "t3-connect",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    });
  });

  it("replaces a learned LAN address when the server reports a new one", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: first[0]!.target,
      profile: first[0]!.profile,
      alternateRoutes: first.slice(1),
    };
    const moved = mergeLearnedRoutes({
      entry,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://10.0.0.42:3773/" }],
      allowInsecure: true,
    });
    expect(ids(moved)).toEqual([`learned:${ENVIRONMENT_ID}:http://10.0.0.42:3773`, "relay"]);
  });

  it("leaves user routes alone and does not learn an address already saved", () => {
    const entry: ConnectionCatalogEntry = {
      target: LAN.target,
      profile: LAN.profile,
      alternateRoutes: [RELAY],
      enabled: true,
    };
    expect(
      mergeLearnedRoutes({
        entry,
        activeRoute: RELAY,
        reported: [{ httpBaseUrl: "http://192.168.1.10:3773" }],
        allowInsecure: true,
      }),
    ).toBeNull();
    expect(
      mergeLearnedRoutes({ entry, activeRoute: RELAY, reported: [], allowInsecure: true }),
    ).toBeNull();
  });

  it("borrows the paired token when learned over a bearer route", () => {
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: LAN.target,
      profile: LAN.profile,
    };
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
    })!;
    const learned = routes.find((route) => connectionRouteKind(route) === "tailnet")!;
    expect(profileOf(learned)).not.toHaveProperty("authorization");
    expect(credentialConnectionId(connectionRouteId(learned.target))).toBe("lan");
  });

  it("keeps a token paired over HTTPS off plain HTTP addresses outside the tailnet", () => {
    const entry = entryWithRoutes(relayOnly, [PUBLIC, RELAY]);
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: PUBLIC,
      reported: [
        { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
        { kind: "tailnet", httpBaseUrl: "https://desk.tail1234.ts.net/" },
      ],
      allowInsecure: true,
    });
    expect(ids(routes)).toEqual([
      `learned:${ENVIRONMENT_ID}:http://100.101.102.103:3773@public`,
      `learned:${ENVIRONMENT_ID}:https://desk.tail1234.ts.net@public`,
      "public",
      "relay",
    ]);
  });

  it("drops a stale plain HTTP route borrowing an HTTPS-paired token while another route is active", () => {
    const lanOrigin = "http://10.0.0.42:3773";
    const stale = learned(`learned:${ENVIRONMENT_ID}:${lanOrigin}@public`, `${lanOrigin}/`);
    const entry = entryWithRoutes(relayOnly, [stale, PUBLIC, RELAY]);
    expect(sendsTokenInClear([stale, PUBLIC, RELAY], stale)).toBe(true);
    expect(ids(usableRoutes(entry))).toEqual(["public", "relay"]);
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: RELAY,
      reported: [{ kind: "lan", httpBaseUrl: `${lanOrigin}/` }],
      allowInsecure: true,
    });
    // The stale route is gone; the address is learned again with T3 Connect's credential.
    expect(ids(routes)).toEqual([`learned:${ENVIRONMENT_ID}:${lanOrigin}`, "public", "relay"]);
    expect(profileOf(routes![0]!)).toMatchObject({ authorization: "t3-connect" });
  });

  it("learns plain HTTP LAN addresses over a token paired over plain HTTP", () => {
    const entry = entryWithRoutes(relayOnly, [LAN, RELAY]);
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: LAN,
      reported: [{ kind: "lan", httpBaseUrl: "http://10.0.0.42:3773/" }],
      allowInsecure: true,
    });
    expect(ids(routes)).toEqual([
      "lan",
      `learned:${ENVIRONMENT_ID}:http://10.0.0.42:3773@lan`,
      "relay",
    ]);
  });

  it("skips plain HTTP from an HTTPS page and never learns loopback", () => {
    expect(
      mergeLearnedRoutes({
        entry: relayOnly,
        activeRoute: RELAY,
        reported: [
          { httpBaseUrl: "http://192.168.1.10:3773/" },
          { httpBaseUrl: "http://127.0.0.1:3773/" },
        ],
        allowInsecure: false,
      }),
    ).toBeNull();
  });

  it("removes learned routes along with the route whose credential they borrow", () => {
    const overRelay = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    expect(routesAfterRemoving(overRelay, "relay")).toEqual([]);

    const paired: ConnectionCatalogEntry = {
      ...relayOnly,
      target: LAN.target,
      profile: LAN.profile,
      alternateRoutes: [RELAY],
    };
    const overLan = mergeLearnedRoutes({
      entry: paired,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
    })!;
    expect(ids(routesAfterRemoving(overLan, "lan"))).toEqual(["relay"]);
    expect(ids(routesAfterRemoving(overLan, "relay"))).toHaveLength(2);
  });

  it("keeps pull request routing trust when a route is learned", () => {
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    const withLearned: ConnectionCatalogEntry = {
      ...relayOnly,
      target: learned[0]!.target,
      profile: learned[0]!.profile,
      alternateRoutes: learned.slice(1),
    };
    expect(pullRequestRoutingConnectionKey(withLearned)).toBe(
      pullRequestRoutingConnectionKey(relayOnly),
    );
  });

  it("keeps the T3 Connect credential when learning over a learned T3 Connect route", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    const learnedLan = first[0]!;
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: learnedLan.target,
      profile: learnedLan.profile,
      alternateRoutes: first.slice(1),
    };
    const next = mergeLearnedRoutes({
      entry,
      activeRoute: learnedLan,
      reported: [
        { httpBaseUrl: "http://192.168.1.10:3773/" },
        { httpBaseUrl: "https://desk.tail1234.ts.net/" },
      ],
      allowInsecure: true,
    })!;
    for (const route of next.filter((candidate) => connectionRouteKind(candidate) !== "relay")) {
      expect(profileOf(route)).toMatchObject({ authorization: "t3-connect" });
      expect(connectionRouteId(route.target)).not.toContain("@");
    }
  });

  it("learns iroh routes with a gateway, refreshes relay hints in place, and drops them", () => {
    expect(
      mergeLearnedRoutes({
        entry: relayOnly,
        activeRoute: RELAY,
        reported: [{ kind: "iroh", httpBaseUrl: IROH_RELAY_1 }],
        allowInsecure: true,
        allowIroh: false,
      }),
    ).toBeNull();

    const added = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ kind: "iroh", httpBaseUrl: IROH_RELAY_1 }],
      allowInsecure: true,
      allowIroh: true,
    })!;
    expect(ids(added)).toEqual([`learned:${ENVIRONMENT_ID}:iroh://${IROH_ID_A}`, "relay"]);
    expect(routeHttpBaseUrl(added[0]!)).toBe(IROH_RELAY_1);
    expect(profileOf(added[0]!)).toMatchObject({
      learned: true,
      authorization: "t3-connect",
      httpBaseUrl: IROH_RELAY_1,
      wsBaseUrl: IROH_RELAY_1,
    });

    const withLearned = entryWithRoutes(relayOnly, added);
    const refreshed = mergeLearnedRoutes({
      entry: withLearned,
      activeRoute: RELAY,
      reported: [{ kind: "iroh", httpBaseUrl: IROH_RELAY_2 }],
      allowInsecure: true,
      allowIroh: true,
    })!;
    expect(ids(refreshed)).toEqual(ids(added));
    expect(routeHttpBaseUrl(refreshed[0]!)).toBe(IROH_RELAY_2);

    const dropped = mergeLearnedRoutes({
      entry: entryWithRoutes(relayOnly, refreshed),
      activeRoute: RELAY,
      reported: [],
      allowInsecure: true,
      allowIroh: true,
    })!;
    expect(ids(dropped)).toEqual(["relay"]);
  });

  it("shares an HTTPS token with iroh without leaking an iroh token to plain HTTP", () => {
    const httpsEntry = entryWithRoutes(relayOnly, [PUBLIC, RELAY]);
    const learnedOverHttps = mergeLearnedRoutes({
      entry: httpsEntry,
      activeRoute: PUBLIC,
      reported: [{ kind: "iroh", httpBaseUrl: IROH_RELAY_1 }],
      allowInsecure: true,
      allowIroh: true,
    })!;
    expect(ids(learnedOverHttps)).toEqual([
      `learned:${ENVIRONMENT_ID}:iroh://${IROH_ID_A}@public`,
      "public",
      "relay",
    ]);
    expect(sendsTokenInClear(learnedOverHttps, learnedOverHttps[0]!)).toBe(false);

    const irohEntry = entryWithRoutes(relayOnly, [IROH, RELAY]);
    expect(
      mergeLearnedRoutes({
        entry: irohEntry,
        activeRoute: IROH,
        reported: [{ kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" }],
        allowInsecure: true,
        allowIroh: true,
      }),
    ).toBeNull();
  });
});
