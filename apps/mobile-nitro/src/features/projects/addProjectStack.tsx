import {
  addProjectRemoteSourceLabel,
  parseAddProjectRemoteSource,
} from "@t3tools/client-runtime/operations/projects";
import { msg } from "gt-i18n";
import { createStackNavigator } from "nitro-ui-navigation";

import type { MessageResolver } from "../../i18n/messages.ts";
import { lazyComponent } from "../../ui/lazyComponent.tsx";
import type { AddProjectRoutes } from "../../routes.ts";

const AddProjectDestinationScreen = lazyComponent(() =>
  import("./AddProjectScreens.tsx").then((module) => module.AddProjectDestinationScreen),
);
const AddProjectLocalScreen = lazyComponent(() =>
  import("./AddProjectScreens.tsx").then((module) => module.AddProjectLocalScreen),
);
const AddProjectNewScreen = lazyComponent(() =>
  import("./AddProjectScreens.tsx").then((module) => module.AddProjectNewScreen),
);
const AddProjectRepositoryScreen = lazyComponent(() =>
  import("./AddProjectScreens.tsx").then((module) => module.AddProjectRepositoryScreen),
);
const AddProjectScreen = lazyComponent(() =>
  import("./AddProjectScreens.tsx").then((module) => module.AddProjectScreen),
);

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
        name="AddProjectNew"
        component={AddProjectNewScreen}
        options={{ title: m(msg("New project")) }}
      />
    </>
  );
}
