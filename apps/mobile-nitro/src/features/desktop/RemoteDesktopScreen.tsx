import { useAtomValue } from "@effect/atom-react";
import {
  remoteDesktopHostNote,
  remoteDesktopUnavailableText,
  remoteDesktopViewLabel,
} from "@t3tools/client-runtime/remote-desktop";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { PreviewStream, type PreviewStreamRef } from "../browser/PreviewStream.tsx";
import { useRemoteDesktopAvailability } from "./remoteDesktopAvailability.ts";

/** apps/mobile's RemoteDesktopRouteScreen: the environment's own desktop, streamed. */
export function RemoteDesktopScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId } = useRoute().params as DetailRoutes["RemoteDesktop"];
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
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

  return (
    <View
      layout={{
        flex: 1,
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
        paddingBottom: bottomInset,
      }}
      style={{ background: theme.sheet }}
    >
      <NavigationBar
        title={{
          text: m(remoteDesktopViewLabel),
          ...(environmentLabel === undefined ? {} : { subtitle: environmentLabel }),
        }}
        actions={{
          items: [{ id: "close", title: m(msg("Close desktop")), systemImage: "xmark" }],
          onSelect: () => navigation.goBack(),
        }}
        {...(session.connected
          ? {
              menu: {
                title: m(msg("Desktop options")),
                items: [
                  {
                    id: "paste",
                    title: m(msg({ context: "verb" })`Paste`),
                    icon: "doc.on.clipboard",
                    disabled: !controlling,
                    onPress: () => streamRef.current?.paste(),
                  },
                  {
                    id: "disconnect",
                    title: m(msg("Disconnect")),
                    icon: "xmark",
                    onPress: () => setSession({ connected: false, notice: null }),
                  },
                ],
              },
            }
          : {})}
      />
      {session.connected ? (
        <PreviewStream
          desktop
          environmentId={environmentId}
          ref={streamRef}
          interactive
          background={theme.sheet}
          onControl={(control) => setControlling(control?.controller === "you")}
          onFailed={(notice) => setSession({ connected: false, notice })}
        />
      ) : (
        <View
          layout={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            gap: 16,
            paddingLeft: 24,
            paddingRight: 24,
          }}
        >
          <Icon name="desktopcomputer" size={32} color={theme.muted} />
          {availability !== "available" ? (
            <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
              {remoteDesktopUnavailableText(availability, m)}
            </Text>
          ) : (
            <>
              {session.notice === null ? null : (
                <Text fontSize={14} color={theme.foreground} textAlign="center" numberOfLines={0}>
                  {session.notice}
                </Text>
              )}
              <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
                {[
                  m(
                    msg(
                      "You will see this machine's screen and control its keyboard and mouse. Connecting disconnects any other device viewing it.",
                    ),
                  ),
                  ...(hostNote === null ? [] : [hostNote]),
                ].join(" ")}
              </Text>
              <Button
                label={session.notice === null ? m(msg("Connect")) : m(msg("Reconnect"))}
                tone="primary"
                onPress={() => setSession({ connected: true, notice: null })}
              />
            </>
          )}
        </View>
      )}
    </View>
  );
}
