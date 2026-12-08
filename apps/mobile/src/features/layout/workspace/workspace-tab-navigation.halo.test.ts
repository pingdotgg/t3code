import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";

import { restoreSettingsLinkState, settingsLinkAction } from "../../settings/settings-navigation";
const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};
const { StackRouter } = NodeModule.createRequire(
  requireFromNative.resolve("@react-navigation/core/package.json"),
)("@react-navigation/routers") as {
  readonly StackRouter: typeof import("@react-navigation/native").StackRouter;
};
const names = (state: { routes: readonly { name: string }[] }) =>
  state.routes.map((route) => route.name);

describe("Settings links", () => {
  it("opens Usage links in the iPhone Usage tab with the requested view", () => {
    const linked = restoreSettingsLinkState(
      { routes: [{ name: "Home" }, { name: "SettingsUsage", params: { tab: "limits" } }] },
      undefined,
      { phoneTabs: true },
    );
    expect(names(linked!)).toEqual(["Home"]);
    expect(linked?.routes[0]?.params).toMatchObject({ haloTab: "usage", tab: "limits" });

    const screens = {
      Home: "",
      Thread: "threads/:environmentId/:threadId",
      Settings: "settings",
      SettingsAbout: "settings/about",
      SettingsUsage: "settings/usage",
    };
    const router = StackRouter({});
    const options = { routeNames: Object.keys(screens), routeParamList: {}, routeGetIdList: {} };
    // The app restores each link before choosing its action, so the test does too.
    const usageLink = () =>
      restoreSettingsLinkState(
        getStateFromPath("settings/usage?tab=limits", { initialRouteName: "Home", screens }),
        undefined,
        { phoneTabs: true },
      )!;

    for (const routes of [
      [{ name: "Home" }, { name: "Thread", params: { environmentId: "e", threadId: "t" } }],
      [{ name: "Home" }, { name: "Settings" }, { name: "SettingsAbout" }],
    ]) {
      const current = router.getRehydratedState({ index: routes.length - 1, routes }, options);
      const next = router.getStateForAction(
        current,
        settingsLinkAction(usageLink(), current, { phoneTabs: true })!,
        options,
      )!;
      expect(names(next)).toEqual(["Home"]);
      expect(next.routes[0]!.key).toBe(current.routes[0]!.key);
      expect(next.routes[0]!.params).toMatchObject({ haloTab: "usage", tab: "limits" });
    }

    // Each link stamps a fresh request, so tapping the widget again reapplies it.
    const home = router.getRehydratedState({ index: 0, routes: [{ name: "Home" }] }, options);
    const first = router.getStateForAction(
      home,
      settingsLinkAction(usageLink(), home, { phoneTabs: true })!,
      options,
    )! as typeof home;
    const second = router.getStateForAction(
      first,
      settingsLinkAction(usageLink(), first, { phoneTabs: true })!,
      options,
    )!;
    expect((second.routes[0]!.params as { tabRequestId: number }).tabRequestId).not.toBe(
      (first.routes[0]!.params as { tabRequestId: number }).tabRequestId,
    );
  });
});

describe("iPhone Workspace page links", () => {
  it("opens pages that left the Settings list over Home", () => {
    for (const page of ["SettingsWorktrees", "SettingsScheduledTasks", "SettingsPermissions"]) {
      const linked = restoreSettingsLinkState(
        { routes: [{ name: "Home" }, { name: page }] },
        undefined,
        { phoneTabs: true },
      );
      expect(names(linked!)).toEqual(["Home", page]);
    }
  });

  it("keeps the Settings list under pages that stay in it", () => {
    const linked = restoreSettingsLinkState(
      { routes: [{ name: "Home" }, { name: "SettingsAbout" }] },
      undefined,
      { phoneTabs: true },
    );
    expect(names(linked!)).toEqual(["Home", "Settings", "SettingsAbout"]);
  });
});
