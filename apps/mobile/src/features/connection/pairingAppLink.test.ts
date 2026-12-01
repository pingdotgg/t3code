import * as NodeModule from "node:module";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { appLinkPrefixes, findLinkedRoute, shouldHandleAppLink } from "../../lib/appLinking";
import {
  PAIRING_APP_LINK_PATH,
  PAIRING_APP_LINK_ROUTE,
  pairingAppLinkState,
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
  screens: { Home: "", [PAIRING_APP_LINK_ROUTE]: PAIRING_APP_LINK_PATH },
};
const token = "fixture+code";
const target = `http://192.168.1.10:3773/pair#token=${encodeURIComponent(token)}`;

function routeAppLink(url: string) {
  const prefix = appLinkPrefixes("y3code:///", null).find((prefix) => url.startsWith(prefix));
  expect(prefix).toBeDefined();
  expect(shouldHandleAppLink(url, false)).toBe(true);
  return findLinkedRoute(
    pairingAppLinkState(url.slice(prefix!.length), (path) => getStateFromPath(path, options)),
    [PAIRING_APP_LINK_ROUTE],
  );
}

describe("CLI pairing links in the mobile router", () => {
  it.each(["y3code", "t3code"])(
    "shows a confirmation for %s links without carrying route hints",
    (scheme) => {
      const link = buildPairingAppLink(target).replace(/^y3code:/, `${scheme}:`);
      const route = routeAppLink(`${link}&autoConnect=1&routeFor=existing&linked=existing`);
      expect(route?.params).toEqual({
        host: "http://192.168.1.10:3773",
        pairingUrl: "http://192.168.1.10:3773/#token=fixture%2Bcode",
      });
      expect(route?.path).toBe("pair");
    },
  );

  it("shows the exact destination of a hosted pairing link, not the link carrier", () => {
    const url =
      "https://app.t3.codes/pair?host=https%3A%2F%2Fconnect.example.com%3A8443%2F#token=abc";
    expect(routeAppLink(buildPairingAppLink(url))?.params).toEqual({
      host: "https://connect.example.com:8443",
      pairingUrl: "https://connect.example.com:8443/#token=abc",
    });
  });

  it.each([
    "not a URL",
    "file:///pair#token=abc",
    "https://name:secret@example.com/pair#token=abc",
    "https://example.com/pair",
    "https://example.com/pair?token=one#token=two",
    "https://example.com/pair#token=%0Aabc",
    "https://example.com/other#token=abc",
    "https://example.com/pair?host=javascript%3Aalert%281%29#token=abc",
    "https://example.com/pair?host=https%3A%2F%2Fuser%40other.example#token=abc",
  ])("rejects malformed pairing inputs (%s)", (input) => {
    const route = routeAppLink(buildPairingAppLink(input));
    expect(route?.name).toBe(PAIRING_APP_LINK_ROUTE);
    expect(route?.params).toBeUndefined();
    expect(route?.path).toBe("pair");
  });

  it("rejects duplicated URLs instead of choosing a destination", () => {
    const link = buildPairingAppLink(target);
    expect(
      routeAppLink(`${link}&pairingUrl=${encodeURIComponent(target)}`)?.params,
    ).toBeUndefined();
  });
});
