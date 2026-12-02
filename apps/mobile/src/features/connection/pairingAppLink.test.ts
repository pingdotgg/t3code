import * as NodeModule from "node:module";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { appLinkPrefixes, findLinkedRoute, shouldHandleAppLink } from "../../lib/appLinking";
import {
  PAIRING_APP_LINK_PATH,
  PAIRING_APP_LINK_ROUTE,
  parsePairingAppLinkNavigation,
  resolvePairingAppLinkInvitation,
  wrapUniversalPairingLink,
} from "./pairingAppLink";

const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as Pick<
  typeof import("@react-navigation/native"),
  "getStateFromPath"
>;
const options = {
  initialRouteName: "Home",
  screens: { Home: "", [PAIRING_APP_LINK_ROUTE]: PAIRING_APP_LINK_PATH, NotFound: "*" },
};
const code = "fixture+code";
const target = `http://192.168.1.10:3773/pair#token=${encodeURIComponent(code)}`;

function routeAppLink(url: string) {
  const prefix = appLinkPrefixes("y3code:///", null).find((prefix) => url.startsWith(prefix));
  expect(prefix).toBeDefined();
  expect(shouldHandleAppLink(url, false)).toBe(true);
  const { state, pairing } = parsePairingAppLinkNavigation(url.slice(prefix!.length), (path) =>
    getStateFromPath(path, options),
  );
  expect(pairing).toBe(true);
  return findLinkedRoute(state, [PAIRING_APP_LINK_ROUTE]);
}

function inviteId(route: ReturnType<typeof routeAppLink>) {
  return (route?.params as { invitationId?: number | null } | undefined)?.invitationId;
}

describe("CLI pairing links in the mobile router", () => {
  it.each(["y3code", "t3code"])("keeps only an opaque invitation for %s links", (scheme) => {
    const link = buildPairingAppLink(target).replace(/^y3code:/, `${scheme}:`);
    const route = routeAppLink(`${link}&autoConnect=1&routeFor=existing&linked=existing`);
    expect(route?.params).toEqual({ invitationId: expect.any(Number) });
    expect(route?.path).toBe("pair");
    expect(JSON.stringify(route)).not.toContain("fixture");
    expect(resolvePairingAppLinkInvitation(inviteId(route))).toEqual({
      id: inviteId(route),
      host: "http://192.168.1.10:3773",
      pairingUrl: "http://192.168.1.10:3773/#token=fixture%2Bcode",
    });
  });

  it("uses the exact destination of a hosted request, not the carrier or outer query", () => {
    const url =
      "https://app.t3.codes/pair?host=https%3A%2F%2Fconnect.example.com%3A8443%2F#token=fixture";
    const route = routeAppLink(`${buildPairingAppLink(url)}&host=https%3A%2F%2Fignored.invalid`);
    const invite = resolvePairingAppLinkInvitation(inviteId(route));
    expect(invite?.host).toBe("https://connect.example.com:8443");
    expect(invite?.host).toBe(new URL(invite!.pairingUrl).origin);
  });

  it.each(["desk", "studio"])("keeps the %s route from app and universal links", (id) => {
    const base = `https://connect.example.com/e/${id}`;
    const link = `${base}/pair#token=fixture`;
    const fromUniversal = wrapUniversalPairingLink(link, ["https://connect.example.com"]);
    const hosted = `https://app.t3.codes/pair?${new URLSearchParams({ host: `${base}/` })}#token=fixture`;
    for (const url of [fromUniversal, buildPairingAppLink(link), buildPairingAppLink(hosted)]) {
      const route = routeAppLink(url);
      expect(resolvePairingAppLinkInvitation(inviteId(route))).toEqual({
        id: inviteId(route),
        host: base,
        pairingUrl: `${base}#token=fixture`,
      });
    }
  });

  it.each(["pair//", "p%61ir"])(
    "rejects %s even when React Navigation normalizes it to PairingAppLink",
    (path) => {
      const oldRoute = routeAppLink(buildPairingAppLink(target));
      const params = new URLSearchParams({
        invitationId: String(inviteId(oldRoute)),
        host: "https://ignored.invalid",
        pairingUrl: target,
        routeFor: "existing",
        autoConnect: "1",
      });
      const rawState = getStateFromPath(`${path}?${params}`, options);
      expect(findLinkedRoute(rawState, [PAIRING_APP_LINK_ROUTE])).toBeDefined();

      const route = routeAppLink(`y3code://${path}?${params}`);
      expect(route?.params).toEqual({ invitationId: null });
      expect(route?.path).toBe("pair");
      expect(resolvePairingAppLinkInvitation(inviteId(oldRoute))).toBeNull();
    },
  );

  it.each([
    "not a URL",
    "file:///pair#token=fixture",
    "https://name:fixture@example.com/pair#token=fixture",
    "https://example.com/pair",
    "https://example.com/pair?token=one#token=two",
    "https://example.com/pair#token=%0Afixture",
    "https://example.com/other#token=fixture",
    "https://example.com/e/alpha/../pair#token=fixture",
    "https://example.com/e/alpha/pair?host=https://example.com/e/beta#token=fixture",
    "https://example.com/pair?host=javascript%3Aalert%281%29#token=fixture",
    "https://example.com/pair?host=https%3A%2F%2Fuser%40other.example#token=fixture",
  ])("rejects malformed pairing inputs (%#)", (input) => {
    const route = routeAppLink(buildPairingAppLink(input));
    expect(route?.name).toBe(PAIRING_APP_LINK_ROUTE);
    expect(route?.params).toEqual({ invitationId: null });
    expect(route?.path).toBe("pair");
  });

  it("rejects duplicated URLs instead of choosing a destination", () => {
    const link = buildPairingAppLink(target);
    expect(routeAppLink(`${link}&pairingUrl=${encodeURIComponent(target)}`)?.params).toEqual({
      invitationId: null,
    });
  });
});
