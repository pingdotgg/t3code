import { describe, expect, it } from "vite-plus/test";

import { kinAppScreen, updateButtonLabel, type KinOverTheAir } from "./kinAppCopy.ts";
import type { KinAppGate } from "./kinAppGate.ts";
import type { KinLink } from "./kinHost.ts";

describe("updateButtonLabel", () => {
  it.each([
    ["https://testflight.apple.com/join/EXAMPLE", "Open TestFlight"],
    ["https://apps.apple.com/app/id000", "Open the App Store"],
    ["https://play.google.com/store/apps/details?id=example", "Open Google Play"],
    ["https://downloads.example.com/kin.apk", "Get the update"],
    ["not a link", "Get the update"],
  ])("%s", (link, label) => {
    expect(updateButtonLabel(link)).toBe(label);
  });
});

describe("kinAppScreen", () => {
  const testflight = "https://testflight.apple.com/join/EXAMPLE";
  const needed = (link: string | null): KinAppGate => ({
    _tag: "updateNeeded",
    link,
    minimumLevel: 3,
  });
  it.each<[string, KinLink, KinAppGate, KinOverTheAir, ReturnType<typeof kinAppScreen>]>([
    [
      "the app is new enough",
      "connected",
      { _tag: "ok" },
      "unavailable",
      { _tag: "home", hostOlder: false },
    ],
    [
      "the host predates the requirement",
      "connected",
      { _tag: "hostOlder" },
      "unavailable",
      { _tag: "home", hostOlder: true },
    ],
    [
      "the requirement is on its way",
      "connected",
      { _tag: "checking" },
      "unavailable",
      { _tag: "home", hostOlder: false },
    ],
    [
      "the first connection attempt is under way",
      "connecting",
      { _tag: "checking" },
      "unavailable",
      { _tag: "home", hostOlder: false },
    ],
    [
      "offline before an answer",
      "offline",
      { _tag: "checking" },
      "unavailable",
      { _tag: "home", hostOlder: false },
    ],
    [
      "offline, even with an old answer",
      "offline",
      needed(testflight),
      "unavailable",
      { _tag: "home", hostOlder: false },
    ],
    [
      "offline, with an older host",
      "offline",
      { _tag: "hostOlder" },
      "unavailable",
      { _tag: "home", hostOlder: false },
    ],
    [
      "too old, the over-the-air step under way",
      "connected",
      needed(testflight),
      "running",
      { _tag: "updating" },
    ],
    [
      "too old, nothing over the air",
      "connected",
      needed(testflight),
      "finished",
      { _tag: "store", link: testflight, label: "Open TestFlight" },
    ],
    [
      "too old, a build without over-the-air",
      "connected",
      needed(testflight),
      "unavailable",
      { _tag: "store", link: testflight, label: "Open TestFlight" },
    ],
    ["too old, no link given", "connected", needed(null), "finished", { _tag: "noLink" }],
    [
      "too old, a mailto link",
      "connected",
      needed("mailto:it@example.com"),
      "finished",
      { _tag: "noLink" },
    ],
    [
      "too old, a plain http link",
      "connected",
      needed("http://testflight.apple.com/join/EXAMPLE"),
      "finished",
      { _tag: "noLink" },
    ],
    [
      "too old, a link that is no address",
      "connected",
      needed("testflight"),
      "finished",
      { _tag: "noLink" },
    ],
  ])("%s", (_, link, gate, overTheAir, screen) => {
    expect(kinAppScreen({ link, gate, overTheAir })).toEqual(screen);
  });
});
