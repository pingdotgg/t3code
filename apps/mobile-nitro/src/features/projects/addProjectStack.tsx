import {
  addProjectRemoteSourceLabel,
  parseAddProjectRemoteSource,
} from "@t3tools/client-runtime/operations/projects";
import { createStackNavigator } from "react-nitro-navigation";

import type { AddProjectRoutes } from "../../routes.ts";
import {
  AddProjectDestinationScreen,
  AddProjectLocalScreen,
  AddProjectNewScreen,
  AddProjectRepositoryScreen,
  AddProjectScreen,
} from "./AddProjectScreens.tsx";

// Only its Screen is used: React Navigation reads any navigator's Screen elements, so the Chats
// and Settings stacks both hold this flow.
const AddProjectStack = createStackNavigator<AddProjectRoutes>();

/** Add project's screens, for a stack whose param list includes `AddProjectRoutes`. */
export function addProjectScreens() {
  return (
    <>
      <AddProjectStack.Screen
        name="AddProject"
        component={AddProjectScreen}
        options={{ title: "Add project" }}
      />
      <AddProjectStack.Screen
        name="AddProjectRepository"
        component={AddProjectRepositoryScreen}
        options={({ route }) => {
          const source = parseAddProjectRemoteSource(route.params.source);
          return { title: source === "url" ? "Git URL" : addProjectRemoteSourceLabel(source) };
        }}
      />
      <AddProjectStack.Screen
        name="AddProjectDestination"
        component={AddProjectDestinationScreen}
        options={{ title: "Clone destination" }}
      />
      <AddProjectStack.Screen
        name="AddProjectLocal"
        component={AddProjectLocalScreen}
        options={{ title: "Local folder" }}
      />
      <AddProjectStack.Screen
        name="AddProjectNew"
        component={AddProjectNewScreen}
        options={{ title: "New project" }}
      />
    </>
  );
}
