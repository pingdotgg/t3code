import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import {
  createStackNavigator,
  NavigationContainer,
  type StackNavigationProp,
  useNavigation,
} from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import { PresentedGroup } from "../../navigation/createSheetStackNavigator.tsx";
import { activeNavigationRouteAtom } from "../../navigation/rootNavigation.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom, cloudSignedOutAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { AddEnvironmentScreen } from "../settings/AddEnvironmentScreen.tsx";
import { accountSheetOpenAtom, openAccount } from "../settings/T3ConnectProfilePage.tsx";
import { WelcomeScreen } from "./WelcomeScreen.tsx";

type WelcomeRoutes = { Welcome: undefined; AddEnvironment: SettingsRoutes["AddEnvironment"] };
const Stack = createStackNavigator<WelcomeRoutes>();

const welcomeDecisionAtom = Atom.make((get) => {
  // Keep the presenter alive until the native sign-in sheet finishes dismissing.
  if (get(accountSheetOpenAtom)) return undefined;
  const route = get(activeNavigationRouteAtom).name;
  if (route === null) return undefined;
  // Signing out happens in Settings; with no environments left the app has nothing else to show.
  if (route !== "Chats" && !get(cloudSignedOutAtom)) return false;
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return undefined;
  if (catalog.entries.size > 0) return false;
  if (!get(cloudAccountLoadedAtom)) return undefined;
  return get(cloudAccountAtom) === null;
});

function Welcome() {
  const navigation = useNavigation<StackNavigationProp<WelcomeRoutes>>();
  return (
    <WelcomeScreen
      onSignIn={openAccount}
      onPair={() => navigation.navigate("AddEnvironment", { mode: "direct" })}
    />
  );
}

export function WelcomeCoordinator() {
  const m = useMessages();
  const decision = useAtomValue(welcomeDecisionAtom);
  const signedOut = useAtomValue(cloudSignedOutAtom);
  const [visible, setVisible] = useState<boolean>();
  // Once dismissed, a return from a link or removing the last computer must not reopen Welcome;
  // only a sign-out that leaves no environments brings it back.
  if ((visible !== false || signedOut) && decision !== undefined && decision !== visible) {
    setVisible(decision);
  }
  if (!visible) return null;
  const dismiss = () => {
    appAtomRegistry.set(cloudSignedOutAtom, false);
    setVisible(false);
  };

  // Keep pairing above Welcome, even when Settings would open it in a split detail column.
  return (
    <PresentedGroup presentation="fullScreenModal" detents={[]} onDismiss={dismiss}>
      <NavigationContainer>
        <Stack.Navigator initialRouteName="Welcome">
          <Stack.Screen name="Welcome" component={Welcome} options={{ headerShown: false }} />
          <Stack.Screen
            name="AddEnvironment"
            component={AddEnvironmentScreen}
            options={{ title: m(msg("Add Environment")) }}
          />
        </Stack.Navigator>
      </NavigationContainer>
    </PresentedGroup>
  );
}
