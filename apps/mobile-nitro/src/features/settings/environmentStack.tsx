import { msg } from "gt-i18n";
import { createStackNavigator } from "nitro-ui-navigation";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { EnvironmentRoutes } from "../../routes.ts";
import { AccessClientScreen } from "./AccessClientScreen.tsx";
import { AccessPermissionsScreen, AccessScreen } from "./AccessScreen.tsx";
import { AddEnvironmentScreen } from "./AddEnvironmentScreen.tsx";
import { EnvironmentScreen } from "./EnvironmentScreen.tsx";
import { EnvironmentsScreen } from "./EnvironmentsScreen.tsx";
import { PairingLinkScreen } from "./PairingLinkScreen.tsx";
import { standardSettings } from "./standardSettings.tsx";

// Only its Screen is used, as in `addProjectScreens`: the Chats and Settings stacks both hold these.
const EnvironmentStack = createStackNavigator<EnvironmentRoutes>();

const StandardEnvironmentScreen = standardSettings(EnvironmentScreen);

/** The Environments pages, for a stack whose param list includes `EnvironmentRoutes`. */
export function environmentScreens(m: MessageResolver) {
  return (
    <>
      <EnvironmentStack.Screen
        name="Environments"
        component={EnvironmentsScreen}
        getId={() => "Environments"}
        options={{ title: m(msg("Environments")) }}
      />
      <EnvironmentStack.Screen
        name="Environment"
        component={StandardEnvironmentScreen}
        options={{ title: m(msg("Environment")) }}
      />
      <EnvironmentStack.Screen
        name="Access"
        component={AccessScreen}
        options={{ title: m(msg("Sharing & access")) }}
      />
      <EnvironmentStack.Screen
        name="AccessPermissions"
        component={AccessPermissionsScreen}
        options={{ title: m(msg("Your permissions")) }}
      />
      <EnvironmentStack.Screen
        name="AccessClient"
        component={AccessClientScreen}
        options={{ title: m(msg("Client")) }}
      />
      <EnvironmentStack.Screen
        name="PairingLink"
        component={PairingLinkScreen}
        options={{ title: m(msg("New pairing link")) }}
      />
      <EnvironmentStack.Screen
        name="AddEnvironment"
        component={AddEnvironmentScreen}
        getId={() => "AddEnvironment"}
        options={{ title: m(msg("Add Environment")) }}
      />
    </>
  );
}
