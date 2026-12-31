import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  remoteDesktopHostNote,
  remoteDesktopUnavailableText,
  remoteDesktopViewLabel,
} from "@t3tools/client-runtime/remote-desktop";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAppForeground } from "../../lib/appState";
import { serverEnvironment } from "../../state/server";
import { PreviewStreamWebView, type PreviewStreamRef } from "../browser/PreviewStreamWebView";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useRemoteDesktopAvailability } from "./useRemoteDesktopAvailability";

type RemoteDesktopRouteScreenProps = StaticScreenProps<{ readonly environmentId: string }>;

/** The environment's own desktop, streamed on the browser viewer's wire. */
export function RemoteDesktopRouteScreen({ route }: RemoteDesktopRouteScreenProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const environmentConfig = serverEnvironment.configValueAtom(environmentId);
  const environmentLabel = useAtomValue(environmentConfig, (config) => config?.environment.label);
  const hostNote = remoteDesktopHostNote(
    useAtomValue(environmentConfig, (config) => config?.environment.platform.os),
    m,
  );
  const availability = useRemoteDesktopAvailability(environmentId);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  // Connecting takes the desktop from any other viewer, so only a press of Connect does it.
  const [session, setSession] = useState<{
    readonly connected: boolean;
    readonly notice: string | null;
  }>({ connected: false, notice: null });
  // Leaving the screen or the app, or losing the right to the desktop, ends the session.
  if (session.connected && !(availability === "available" && focused && foreground)) {
    setSession({ connected: false, notice: null });
  }
  const [controlling, setControlling] = useState(false);
  const streamRef = useRef<PreviewStreamRef>(null);
  const background = themeVariables["--color-sheet-solid"];

  return (
    <View className="flex-1" style={{ backgroundColor: background }}>
      <AppBar
        title={m(remoteDesktopViewLabel)}
        subtitle={environmentLabel}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Close desktop`}
        menus={
          session.connected
            ? [
                {
                  title: gt`Desktop options`,
                  icon: "ellipsis",
                  items: [
                    {
                      id: "paste",
                      title: gt({ context: "verb" })`Paste`,
                      icon: "doc.on.clipboard",
                      disabled: !controlling,
                      onPress: () => streamRef.current?.paste(),
                    },
                    {
                      id: "disconnect",
                      title: gt`Disconnect`,
                      icon: "xmark",
                      onPress: () => setSession({ connected: false, notice: null }),
                    },
                  ],
                },
              ]
            : []
        }
      />
      <View className="flex-1" style={{ paddingBottom: insets.bottom }}>
        {session.connected ? (
          <PreviewStreamWebView
            desktop
            environmentId={environmentId}
            ref={streamRef}
            interactive
            background={background}
            onControl={(control) => setControlling(control?.controller === "you")}
            onFailed={(notice) => setSession({ connected: false, notice })}
          />
        ) : (
          <View className="flex-1 items-center justify-center gap-4 px-6">
            <SymbolView
              name="desktopcomputer"
              size={32}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
            {availability !== "available" ? (
              <AppText selectable className="text-center text-sm text-foreground-muted">
                {remoteDesktopUnavailableText(availability, m)}
              </AppText>
            ) : (
              <>
                {session.notice === null ? null : (
                  <AppText selectable className="text-center text-sm text-foreground">
                    {session.notice}
                  </AppText>
                )}
                <AppText className="text-center text-sm text-foreground-muted">
                  {gt`You will see this machine's screen and control its keyboard and mouse. Connecting disconnects any other device viewing it.`}
                  {hostNote === null ? null : ` ${hostNote}`}
                </AppText>
                <View className="items-center">
                  <Button
                    label={session.notice === null ? gt`Connect` : gt`Reconnect`}
                    tone="primary"
                    onPress={() => setSession({ connected: true, notice: null })}
                  />
                </View>
              </>
            )}
          </View>
        )}
      </View>
    </View>
  );
}
