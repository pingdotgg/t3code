import { expect, it } from "vite-plus/test";

import { createLaunchSplashHomeRows, splashCanHide } from "./home-launch-splash";

const launched = {
  preferencesReady: true,
  shellCachesRead: true,
  homeRowsPending: false,
  waitEnded: false,
};

it.each([
  {
    name: "hides when the cached shells are read and no rows wait for layout",
    input: launched,
    hides: true,
  },
  {
    name: "stops waiting for rows at the limit",
    input: { ...launched, homeRowsPending: true, waitEnded: true },
    hides: true,
  },
])("the launch splash $name", ({ input, hides }) => {
  expect(splashCanHide(input)).toBe(hides);
});

it("the launch splash waits for a sidebar's rows, not Home's, when another route opens", () => {
  const rows = createLaunchSplashHomeRows();
  rows.hold();
  rows.coverHome();
  expect(rows.pending()).toBe(false);
  rows.hold("sidebar");
  expect(rows.pending()).toBe(true);
  rows.settle();
  expect(rows.pending()).toBe(false);
});
