import { RegistryContext } from "@effect/atom-react";
import { useEffect } from "react";
import {
  createBottomTabNavigator,
  createStackNavigator,
  NavigationContainer,
} from "react-nitro-navigation";

import { HomeScreen } from "./features/home/HomeScreen.tsx";
import { SettingsTab } from "./features/settings/SettingsTab.tsx";
import { ThreadScreen } from "./features/thread/ThreadScreen.tsx";
import type { RootRoutes, TabRoutes } from "./routes.ts";
import { startCloudAccount } from "./state/cloud.ts";
import { loadPreferences } from "./state/preferences.ts";
import { appAtomRegistry } from "./state/registry.ts";

const Tabs = createBottomTabNavigator<TabRoutes>();
const RootStack = createStackNavigator<RootRoutes>();

export function App() {
  // Restores the Clerk session and saved preferences; Clerk failures surface on the Connect screen.
  useEffect(() => {
    startCloudAccount().catch(() => undefined);
    void loadPreferences();
  }, []);

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <NavigationContainer>
        <RootStack.Navigator initialRouteName="Tabs">
          <RootStack.Screen name="Tabs" component={TabsScreen} options={{ headerShown: false }} />
          <RootStack.Screen
            name="Thread"
            component={ThreadScreen}
            options={({ route }) => ({ title: route.params.title })}
          />
        </RootStack.Navigator>
      </NavigationContainer>
    </RegistryContext.Provider>
  );
}

function TabsScreen() {
  return (
    <Tabs.Navigator initialRouteName="Chats">
      <Tabs.Screen
        name="Chats"
        component={HomeScreen}
        options={{
          title: "Chats",
          tabBarIcon: { sfSymbol: "bubble.left.and.text.bubble.right" },
        }}
      />
      <Tabs.Screen
        name="SettingsTab"
        component={SettingsTab}
        options={{ title: "Settings", tabBarIcon: { sfSymbol: "gearshape" } }}
      />
    </Tabs.Navigator>
  );
}
