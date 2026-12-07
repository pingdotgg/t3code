import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";
import {
  androidSettingsStack,
  androidWorkspaceTabNavigationState,
  type AndroidWorkspaceNavigationTab,
} from "./android-workspace-tabs";

type Navigation = typeof import("@react-navigation/native");
const require = NodeModule.createRequire(import.meta.url);
const { CommonActions, StackRouter } = NodeModule.createRequire(
  require.resolve("@react-navigation/native/package.json"),
)("@react-navigation/core") as Pick<Navigation, "CommonActions" | "StackRouter">;

const route = (name: string) => ({ key: `${name}-1`, name });

describe("androidSettingsStack", () => {
  it("takes the Settings list and its pages off the root stack, leaving routes above them", () => {
    const routes = ["Home", "Settings", "SettingsAppearance", "SettingsLegal", "Thread"].map(route);
    expect(androidSettingsStack(routes)).toEqual({
      stack: [routes[0], routes[3], routes[4]],
      settingsPages: [routes[2]],
    });
  });

  it("leaves a stack without the Settings tab alone", () => {
    // A usage account opened from the Usage tab is a Settings page without the Settings list.
    const routes = ["Home", "SettingsUsageAccount"].map(route);
    expect(androidSettingsStack(routes)).toEqual({ stack: routes, settingsPages: null });
  });
});

it("keeps Home under every tab press, with no Settings list on the root native stack and no route preloaded after it showed", () => {
  const router = StackRouter({});
  const options = {
    routeNames: ["Home", "Settings", "SettingsAppearance", "Thread"],
    routeParamList: {},
    routeGetIdList: {},
  };
  let state = router.getInitialState(options);
  const homeKey = state.routes[0]!.key;
  const shown = new Set<string>();
  const apply = (action: Parameters<typeof router.getStateForAction>[1]) => {
    state = router.getStateForAction(state, action, options) as typeof state;
    for (const each of state.routes) shown.add(each.key);
    expect(state.preloadedRoutes.filter((each) => shown.has(each.key))).toEqual([]);
    const { stack } = androidSettingsStack(state.routes);
    expect(stack[0]?.key).toBe(homeKey);
    expect(stack.map((each) => each.name)).not.toContain("Settings");
  };
  const press = (tab: AndroidWorkspaceNavigationTab) =>
    apply(CommonActions.reset(androidWorkspaceTabNavigationState(state, tab)));

  press("settings");
  apply(CommonActions.navigate("SettingsAppearance"));
  press("pullRequests");
  press("settings");
  apply(CommonActions.navigate("SettingsAppearance"));
  apply(CommonActions.navigate("Thread"));
  apply(CommonActions.goBack());
  press("threads");
  press("settings");

  expect(state.routes.map((each) => each.name)).toEqual(["Home", "Settings"]);
});
