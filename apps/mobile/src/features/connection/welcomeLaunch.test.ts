import { expect, it } from "vite-plus/test";

import { launchOpensWelcome } from "./welcomeLaunch";

it("opens Welcome only for a plain launch with no saved environment", () => {
  expect(launchOpensWelcome({ hasConnections: false, routeNames: ["Home"] })).toBe(true);
  expect(launchOpensWelcome({ hasConnections: true, routeNames: ["Home"] })).toBe(false);
  expect(
    launchOpensWelcome({ hasConnections: false, routeNames: ["Home", "ConnectionsNew"] }),
  ).toBe(false);
  expect(launchOpensWelcome({ hasConnections: false, routeNames: ["NotFound"] })).toBe(false);
});
