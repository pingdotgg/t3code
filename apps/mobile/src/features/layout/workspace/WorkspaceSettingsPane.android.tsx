import {
  NavigationHelpersContext,
  NavigationRouteContext,
  useNavigation,
  type ParamListBase,
} from "@react-navigation/native";
import { NativeStackView, type NativeStackNavigationProp } from "@react-navigation/native-stack";
import { use, type ComponentProps } from "react";

import { HardwareBackFocusContext } from "../../../lib/backHandler";
import { SettingsRouteScreen } from "../../settings/SettingsRouteScreen";
import { WorkspaceSettingsPagesContext } from "../workspace-presentation-context";

type Descriptor = ComponentProps<typeof NativeStackView>["descriptors"][string];

// Not a root route: the list keeps this screen and its key across visits to Settings.
const LIST_ROUTE = { key: "settings-list", name: "Settings" };

/**
 * The Settings tab as one of Home's panes: its list at the bottom of a stack of its own, with the
 * Settings pages it opens pushed above it. The pages' routes still live on the root stack.
 */
export function WorkspaceSettingsPane(props: {
  readonly stateKey: string;
  /** Nothing is open above the list. */
  readonly listOnTop: boolean;
}) {
  const pages = use(WorkspaceSettingsPagesContext);
  const navigation = use(NavigationHelpersContext)!;
  const home = useNavigation<NativeStackNavigationProp<ParamListBase>>();
  const list = <SettingsRouteScreen />;
  const listDescriptor: Descriptor = {
    route: LIST_ROUTE,
    navigation: home,
    options: { headerShown: false },
    render: () => (
      <HardwareBackFocusContext value={props.listOnTop}>
        <NavigationRouteContext value={LIST_ROUTE}>{list}</NavigationRouteContext>
      </HardwareBackFocusContext>
    ),
  };
  const routes = [LIST_ROUTE, ...(pages?.routes ?? [])];
  const descriptors = { ...pages?.descriptors, [LIST_ROUTE.key]: listDescriptor };
  return (
    <NativeStackView
      // The pages' descriptors bring their own route and focus.
      presentationEnvelope
      state={{
        type: "stack",
        key: props.stateKey,
        stale: false,
        index: routes.length - 1,
        routes,
        routeNames: routes.map((route) => route.name),
        preloadedRoutes: [],
      }}
      navigation={navigation}
      descriptors={descriptors}
      describe={(route) => descriptors[route.key] ?? listDescriptor}
    />
  );
}
