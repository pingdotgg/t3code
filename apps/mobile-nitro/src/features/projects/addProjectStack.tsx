import {
  addProjectRemoteSourceLabel,
  parseAddProjectRemoteSource,
} from "@t3tools/client-runtime/operations/projects";
import { msg } from "gt-i18n";
import { createStackNavigator } from "nitro-ui-navigation";

import type { MessageResolver } from "../../i18n/messages.ts";
import { lazyScreen } from "../../navigation/lazyScreen.ts";
import type { AddProjectRoutes } from "../../routes.ts";

declare function require(id: string): unknown;

type AddProjectScreensModule = typeof import("./AddProjectScreens.tsx");
const loadAddProjectScreens = () => require("./AddProjectScreens.tsx") as AddProjectScreensModule;

const getAddProjectScreen = lazyScreen(() => loadAddProjectScreens().AddProjectScreen);
const getAddProjectRepositoryScreen = lazyScreen(
  () => loadAddProjectScreens().AddProjectRepositoryScreen,
);
const getAddProjectDestinationScreen = lazyScreen(
  () => loadAddProjectScreens().AddProjectDestinationScreen,
);
const getAddProjectLocalScreen = lazyScreen(() => loadAddProjectScreens().AddProjectLocalScreen);
const getAddProjectNewScreen = lazyScreen(() => loadAddProjectScreens().AddProjectNewScreen);

// Only its Screen is used: React Navigation reads any navigator's Screen elements, so the Chats
// and Settings stacks both hold this flow.
const AddProjectStack = createStackNavigator<AddProjectRoutes>();

/**
 * Add project's screens, for a stack whose param list includes `AddProjectRoutes`. `m` is the
 * navigator component's `useMessages()`, so titles follow a language switch.
 */
export function addProjectScreens(m: MessageResolver) {
  return (
    <>
      <AddProjectStack.Screen
        name="AddProject"
        getComponent={getAddProjectScreen}
        options={{ title: m(msg("Add project")) }}
      />
      <AddProjectStack.Screen
        name="AddProjectRepository"
        getComponent={getAddProjectRepositoryScreen}
        options={({ route }) => {
          const source = parseAddProjectRemoteSource(route.params.source);
          return { title: addProjectRemoteSourceLabel(source, m) };
        }}
      />
      <AddProjectStack.Screen
        name="AddProjectDestination"
        getComponent={getAddProjectDestinationScreen}
        options={{ title: m(msg("Clone destination")) }}
      />
      <AddProjectStack.Screen
        name="AddProjectLocal"
        getComponent={getAddProjectLocalScreen}
        options={{ title: m(msg("Local folder")) }}
      />
      <AddProjectStack.Screen
        name="AddProjectNew"
        getComponent={getAddProjectNewScreen}
        options={{ title: m(msg("New project")) }}
      />
    </>
  );
}
