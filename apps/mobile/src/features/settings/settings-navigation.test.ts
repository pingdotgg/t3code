import type { NavigationState } from "@react-navigation/native";
import { expect, it } from "vite-plus/test";

import type { RootStackNavigation, RootStackResetAction } from "../../lib/root-stack-reset";
import { threadSelectionDeferral } from "../layout/deferred-navigation";
import { openSettings } from "./settings-navigation";

const home = { key: "home", name: "Home" };
const list = { key: "list", name: "Settings" };

function rootNavigation(...routes: { key: string; name: string }[]) {
  const dispatched: RootStackResetAction[] = [];
  let state = { key: "root", index: routes.length - 1, routes } as unknown as NavigationState;
  return {
    dispatched,
    dispatch: (action: RootStackResetAction) => void dispatched.push(action),
    getParent: () => undefined,
    getState: () => state,
    pop: () => {
      state = { ...state, index: state.index - 1, routes: state.routes.slice(0, -1) };
    },
  } satisfies RootStackNavigation & Record<string, unknown>;
}

// regression: #57773 a Settings page tapped while native Back popped another opened with no Back
it("opens a Settings page tapped during native Back only after the pop ends", async () => {
  const navigation = rootNavigation(home, list, { key: "general", name: "SettingsGeneral" });

  threadSelectionDeferral.hold(true);
  openSettings(navigation, "SettingsThreadRows");
  expect(navigation.dispatched).toEqual([]);

  threadSelectionDeferral.hold(false);
  navigation.pop();
  await Promise.resolve();
  expect(navigation.dispatched).toHaveLength(1);
  expect(navigation.dispatched[0]?.payload).toMatchObject({
    index: 2,
    routes: [home, list, { name: "SettingsThreadRows" }],
  });
});
