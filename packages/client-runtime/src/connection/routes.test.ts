import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "@effect/vitest";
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
  findRoutesToSameAddress,
  findRouteToSameAddress,
  httpToWebSocketUrl,
  insertRoute,
  entryWithRoutes,
  mergeLearnedRoutes,
  isDirectUploadConnection,
  routeHttpProtocol,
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
    expect(routeKeepsItsHost(direct("ts-tls-upper", "HTTPS://DESK.TAIL1234.TS.NET:443/"))).toBe(
      true,
    );
    expect(routeKeepsItsHost(direct("lo", "http://127.0.0.1:3773/"))).toBe(true);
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
    expect(isDirectUploadConnection(null)).toBe(false);
  });

  it("translates the Tailscale HTTPS label", () => {
    const resolve: M = (encodedMsg, options) => {
      const english = mSource(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    expect(connectionRouteLabelText(TAILNET, resolve)).toBe("[Tailscale HTTPS]");
    expect(
      connectionRouteLabelText(direct("ts-upper", "HTTPS://DESK.TAIL1234.TS.NET:443/"), resolve),
    ).toBe("[Tailscale HTTPS]");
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

  it("matches all saved and learned routes with different URL casing or explicit default ports", () => {
    const savedHttps = direct("saved-https", "https://BOX.TS.NET:443/");
    const learnedDup = learned("learned-https", "https://box.ts.net/");
    const savedHttp = direct("saved-http", "HTTP://192.168.1.10:80/");
    expect(
      findRouteToSameAddress([savedHttps, savedHttp], direct("canon-https", "https://box.ts.net/")),
    ).toBe(savedHttps);
    expect(
      findRoutesToSameAddress(
        [learnedDup, savedHttp, savedHttps],
        direct("canon-https", "https://box.ts.net/"),
      ),
    ).toEqual([learnedDup, savedHttps]);
    expect(
      findRouteToSameAddress([savedHttps, savedHttp], direct("canon-http", "http://192.168.1.10")),
    ).toBe(savedHttp);
    expect(
      findRouteToSameAddress([savedHttps], direct("other-port", "https://box.ts.net:8443/")),
    ).toBeUndefined();
    expect(
      findRoutesToSameAddress([savedHttps], direct("other-port", "https://box.ts.net:8443/")),
    ).toEqual([]);
  });

  it("reads HTTP(S) protocols without invoking URL on plain addresses and matches URL on edge cases", () => {
    const urlSpy = vi.spyOn(globalThis, "URL").mockImplementation(() => {
      throw new Error("URL should not be called on plain HTTP(S) addresses.");
    });
    try {
      expect(routeHttpProtocol("https://desk.tail1234.ts.net/")).toBe("https:");
      expect(routeHttpProtocol("http://192.168.1.10:3773/")).toBe("http:");
      expect(routeHttpProtocol("https://box.example.com:443/path")).toBe("https:");
      expect(routeHttpProtocol(null)).toBeNull();
    } finally {
      urlSpy.mockRestore();
    }

    expect(routeHttpProtocol("HTTPS://BOX.TS.NET:443/")).toBe("https:");
    expect(routeHttpProtocol("HTTP://192.168.1.10:80/")).toBe("http:");
    expect(routeHttpProtocol("http://[::1]:3773/")).toBe("http:");
    expect(routeHttpProtocol("wss://box.example.com/")).toBeNull();
    expect(routeHttpProtocol("not-a-url")).toBeNull();
    expect(routeHttpProtocol("http://box.example.com:99999/")).toBeNull();
  });

  it("converts HTTP(S) URLs to WebSocket URLs case-insensitively", () => {
    expect(httpToWebSocketUrl("https://box.example.test/")).toBe("wss://box.example.test/");
    expect(httpToWebSocketUrl("http://192.168.1.10:3773/")).toBe("ws://192.168.1.10:3773/");
    expect(httpToWebSocketUrl("HTTPS://BOX.EXAMPLE:443/")).toBe("wss://BOX.EXAMPLE:443/");
    expect(httpToWebSocketUrl("HTTP://192.168.1.10:80/path")).toBe("ws://192.168.1.10:80/path");
    expect(httpToWebSocketUrl("wss://already.example.test/")).toBe("wss://already.example.test/");
    expect(httpToWebSocketUrl("")).toBe("");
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

  it("does not duplicate a saved route with different URL casing or explicit default port", () => {
    const savedUpper = direct("saved-tailnet", "https://BOX.TS.NET:443/");
    const entry = entryWithRoutes(relayOnly, [savedUpper, RELAY]);
    expect(
      mergeLearnedRoutes({
        entry,
        activeRoute: RELAY,
        reported: [{ httpBaseUrl: "https://box.ts.net/", kind: "tailnet" }],
        allowInsecure: true,
      }),
    ).toBeNull();

    const savedHttpPort80 = direct("saved-lan", "http://192.168.1.10:80/");
    const httpEntry = entryWithRoutes(relayOnly, [savedHttpPort80, RELAY]);
    expect(
      mergeLearnedRoutes({
        entry: httpEntry,
        activeRoute: RELAY,
        reported: [{ httpBaseUrl: "http://192.168.1.10/", kind: "lan" }],
        allowInsecure: true,
      }),
    ).toBeNull();

    // Non-default ports and mismatched schemes remain distinct origins.
    const distinctPort = mergeLearnedRoutes({
      entry,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "https://box.ts.net:8443/", kind: "tailnet" }],
      allowInsecure: true,
    });
    expect(ids(distinctPort)).toEqual([
      "saved-tailnet",
      `learned:${ENVIRONMENT_ID}:https://box.ts.net:8443`,
      "relay",
    ]);
  });

  it("updates tailnet network classification and drops existing learned duplicates for non-canonical saved routes", () => {
    const savedVpn = direct("saved-ts-ip", "HTTP://100.101.102.103:80/");
    const existingDuplicate = learned(
      `learned:${ENVIRONMENT_ID}:http://100.101.102.103`,
      "http://100.101.102.103/",
    );
    const entry = entryWithRoutes(relayOnly, [savedVpn, existingDuplicate, RELAY]);
    const next = mergeLearnedRoutes({
      entry,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://100.101.102.103/", kind: "tailnet" }],
      allowInsecure: true,
    });
    expect(ids(next)).toEqual(["saved-ts-ip", "relay"]);
    expect(profileOf(next![0]!)).toMatchObject({ network: "tailscale" });
  });

  it("blocks uppercase HTTP learned routes from borrowing an HTTPS-paired token in the clear", () => {
    const stale = learned(
      `learned:${ENVIRONMENT_ID}:http://10.0.0.42:3773@public`,
      "HTTP://10.0.0.42:3773/",
    );
    expect(sendsTokenInClear([stale, PUBLIC, RELAY], stale)).toBe(true);
  });

  it("drops an orphaned learned route whose owner ID is missing and re-learns it under the active route", () => {
    const currentOwner = direct(
      `bearer:${ENVIRONMENT_ID}:https://box.example.test`,
      "https://box.example.test/",
    );
    const orphaned = learned(
      `learned:${ENVIRONMENT_ID}:https://box.tail123.ts.net@bearer:${ENVIRONMENT_ID}`,
      "https://box.tail123.ts.net/",
    );
    const entry = entryWithRoutes(relayOnly, [orphaned, currentOwner]);
    const next = mergeLearnedRoutes({
      entry,
      activeRoute: currentOwner,
      reported: [{ httpBaseUrl: "https://box.tail123.ts.net/", kind: "tailnet" }],
      allowInsecure: true,
    });
    expect(ids(next)).toEqual([
      `learned:${ENVIRONMENT_ID}:https://box.tail123.ts.net@bearer:${ENVIRONMENT_ID}:https://box.example.test`,
      `bearer:${ENVIRONMENT_ID}:https://box.example.test`,
    ]);
  });

  it("drops an orphaned relay-learned route when no relay route remains and re-learns it under the active bearer route", () => {
    const relayLearnedBase = learned(
      `learned:${ENVIRONMENT_ID}:https://desk.tail1234.ts.net`,
      "https://desk.tail1234.ts.net/",
    );
    const relayLearnedProfile = Option.getOrThrow(
      relayLearnedBase.profile,
    ) as BearerConnectionProfile;
    const orphanedRelayLearned: ConnectionRoute = {
      target: relayLearnedBase.target,
      profile: Option.some(
        new BearerConnectionProfile({
          ...relayLearnedProfile,
          authorization: "t3-connect",
          network: "tailscale",
        }),
      ),
    };
    const entry = entryWithRoutes(relayOnly, [orphanedRelayLearned, PUBLIC]);
    const next = mergeLearnedRoutes({
      entry,
      activeRoute: PUBLIC,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/", kind: "tailnet" }],
      allowInsecure: true,
    });
    expect(ids(next)).toEqual([
      `learned:${ENVIRONMENT_ID}:https://desk.tail1234.ts.net@public`,
      "public",
    ]);
    expect(profileOf(next![0]!)).not.toHaveProperty("authorization");
  });
});
