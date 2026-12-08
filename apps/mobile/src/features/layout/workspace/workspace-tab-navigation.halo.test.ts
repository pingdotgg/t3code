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
  it("opens Usage links directly above Home without Settings on iPhone", () => {
    const linked = restoreSettingsLinkState(
      { routes: [{ name: "Home" }, { name: "SettingsUsage", params: { tab: "limits" } }] },
      undefined,
      { phoneTabs: true },
    );
    expect(names(linked!)).toEqual(["Home", "SettingsUsage"]);
    expect(linked?.routes[1]?.params).toMatchObject({ tab: "limits" });

    const screens = {
      Home: "",
      Thread: "threads/:environmentId/:threadId",
      Settings: "settings",
      SettingsAbout: "settings/about",
      SettingsUsage: "settings/usage",
    };
    const router = StackRouter({});
    const options = { routeNames: Object.keys(screens), routeParamList: {}, routeGetIdList: {} };
    const usageLink = getStateFromPath("settings/usage?tab=limits", {
      initialRouteName: "Home",
      screens,
    })!;

    const fromThread = router.getRehydratedState(
      {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Thread", params: { environmentId: "e", threadId: "t" } },
        ],
      },
      options,
    );
    const overThread = router.getStateForAction(
      fromThread,
      settingsLinkAction(usageLink, fromThread, { phoneTabs: true })!,
      options,
    )!;
    expect(names(overThread)).toEqual(["Home", "Thread", "SettingsUsage"]);
    expect(overThread.routes[2]!.params).toMatchObject({ tab: "limits" });

    const fromSettings = router.getRehydratedState(
      { index: 2, routes: [{ name: "Home" }, { name: "Settings" }, { name: "SettingsAbout" }] },
      options,
    );
    const overHome = router.getStateForAction(
      fromSettings,
      settingsLinkAction(usageLink, fromSettings, { phoneTabs: true })!,
      options,
    )!;
    expect(names(overHome)).toEqual(["Home", "SettingsUsage"]);
    expect(overHome.routes[1]!.params).toMatchObject({ tab: "limits" });

    // Reopening Usage via the widget while Usage is already open stamps a fresh tabRequestId.
    const overHomeState = overHome as typeof fromSettings;
    const reopened = router.getStateForAction(
      overHomeState,
      settingsLinkAction(usageLink, overHomeState, { phoneTabs: true })!,
      options,
    )!;
    expect(reopened.routes[1]!.key).toBe(overHome.routes[1]!.key);
    expect((reopened.routes[1]!.params as { tabRequestId?: number }).tabRequestId).not.toBe(
      (overHome.routes[1]!.params as { tabRequestId?: number }).tabRequestId,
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
