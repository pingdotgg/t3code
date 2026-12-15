import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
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
import { lazyScreen } from "../../navigation/lazyScreen.ts";
import { activeNavigationRouteAtom } from "../../navigation/rootNavigation.ts";
import type { SettingsRoutes } from "../../routes.ts";
import {
  accountSheetOpenAtom,
  cloudAccountAtom,
  cloudAccountLoadedAtom,
} from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";

declare function require(id: string): unknown;

type WelcomeRoutes = { Welcome: undefined; AddEnvironment: SettingsRoutes["AddEnvironment"] };
const Stack = createStackNavigator<WelcomeRoutes>();

const getWelcome = lazyScreen(() => {
  const { WelcomeScreen } = require("./WelcomeScreen.tsx") as typeof import("./WelcomeScreen.tsx");
  const { openAccount } =
    require("../settings/T3ConnectProfilePage.tsx") as typeof import("../settings/T3ConnectProfilePage.tsx");
  return function Welcome() {
    const navigation = useNavigation<StackNavigationProp<WelcomeRoutes>>();
    return (
      <WelcomeScreen
        onSignIn={openAccount}
        onPair={() => navigation.navigate("AddEnvironment", { mode: "direct" })}
      />
    );
  };
});

const getAddEnvironmentScreen = lazyScreen(
  () =>
    (
      require("../settings/AddEnvironmentScreen.tsx") as typeof import("../settings/AddEnvironmentScreen.tsx")
    ).AddEnvironmentScreen,
);

const welcomeDecisionAtom = Atom.make((get) => {
  // Keep the presenter alive until the native sign-in sheet finishes dismissing.
  if (get(accountSheetOpenAtom)) return undefined;
  const route = get(activeNavigationRouteAtom).name;
  if (route === null) return undefined;
  if (route !== "Chats") return false;
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return undefined;
  if (catalog.entries.size > 0) return false;
  if (!get(cloudAccountLoadedAtom)) return undefined;
  return get(cloudAccountAtom) === null;
});

export function WelcomeCoordinator() {
  const m = useMessages();
  const decision = useAtomValue(welcomeDecisionAtom);
  const [visible, setVisible] = useState<boolean>();
  // Once dismissed, a return from a link or removing the last computer must not reopen Welcome.
  if (visible !== false && decision !== undefined && decision !== visible) setVisible(decision);
  if (!visible) return null;

  // Keep pairing above Welcome, even when Settings would open it in a split detail column.
  return (
    <PresentedGroup presentation="fullScreenModal" detents={[]} onDismiss={() => setVisible(false)}>
      <NavigationContainer>
        <Stack.Navigator initialRouteName="Welcome">
          <Stack.Screen name="Welcome" getComponent={getWelcome} options={{ headerShown: false }} />
          <Stack.Screen
            name="AddEnvironment"
            getComponent={getAddEnvironmentScreen}
            options={{ title: m(msg("Add Environment")) }}
          />
        </Stack.Navigator>
      </NavigationContainer>
    </PresentedGroup>
  );
}
