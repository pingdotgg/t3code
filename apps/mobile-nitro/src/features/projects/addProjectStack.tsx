import {
  addProjectRemoteSourceLabel,
  parseAddProjectRemoteSource,
} from "@t3tools/client-runtime/operations/projects";
import { msg } from "gt-i18n";
import { createStackNavigator } from "nitro-ui-navigation";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { AddProjectRoutes } from "../../routes.ts";
import {
  AddProjectDestinationScreen,
  AddProjectLocalScreen,
  AddProjectNewScreen,
  AddProjectRepositoryScreen,
  AddProjectScreen,
} from "./AddProjectScreens.tsx";
import { ImportProjectsScreen } from "./ImportProjectsScreen.tsx";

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
        component={AddProjectScreen}
        options={{ title: m(msg("Add project")) }}
      />
      <AddProjectStack.Screen
        name="AddProjectRepository"
        component={AddProjectRepositoryScreen}
        options={({ route }) => {
          const source = parseAddProjectRemoteSource(route.params.source);
          return { title: addProjectRemoteSourceLabel(source, m) };
        }}
      />
      <AddProjectStack.Screen
        name="AddProjectDestination"
        component={AddProjectDestinationScreen}
        options={{ title: m(msg("Clone destination")) }}
      />
      <AddProjectStack.Screen
        name="AddProjectLocal"
        component={AddProjectLocalScreen}
        options={{ title: m(msg("Local folder")) }}
      />
      <AddProjectStack.Screen
        name="AddProjectImport"
        component={ImportProjectsScreen}
        options={{ title: m(msg("Import projects")) }}
      />
      <AddProjectStack.Screen
        name="AddProjectNew"
        component={AddProjectNewScreen}
        options={{ title: m(msg("New project")) }}
      />
    </>
  );
}
