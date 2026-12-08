import { useNavigation } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { T, useGT } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import {
  KeyboardController,
  KeyboardStickyView,
  useKeyboardState,
} from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  ComposerToolbarButton,
  ComposerToolbarRow,
  ComposerToolbarScroller,
} from "../../components/ComposerToolbar";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useContentTopInset } from "../../components/ui/useBarInset";
import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  stepTerminalFontSize,
  TERMINAL_FONT_SIZE_STEP,
} from "../../lib/appearancePreferences";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { TerminalSurface, type TerminalSurfaceHandle } from "../terminal/NativeTerminalSurface";
import {
  encodeTerminalPaste,
  resolveModifiedTerminalInput,
  type PendingModifier,
} from "../terminal/terminalInput";
import { getMobileTerminalTheme } from "../terminal/terminalTheme";
import { openAppPermissionSettings, openTermuxApp } from "./nativeTermuxBridge";
import { useLocalTermuxSession } from "./useLocalTermuxSession";

const TERMINAL_ACCESSORY_HEIGHT = 48;
const TERMINAL_ACCESSORY_VERTICAL_PADDING = 6;
const TERMUX_EXTERNAL_APPS_SETUP_COMMAND =
  "mkdir -p ~/.termux && grep -qxF 'allow-external-apps = true' ~/.termux/termux.properties || echo 'allow-external-apps = true' >> ~/.termux/termux.properties && termux-reload-settings";

type TermuxToolbarAction =
  | { readonly key: string; readonly kind: "write"; readonly label: string; readonly data: string }
  | {
      readonly key: string;
      readonly kind: "modifier";
      readonly label: string;
      readonly modifier: PendingModifier;
    }
  | { readonly key: string; readonly kind: "clear"; readonly label: string };

const TERMUX_TOOLBAR_ACTIONS: ReadonlyArray<TermuxToolbarAction> = [
  { key: "esc", kind: "write", label: "Esc", data: "\u001b" },
  { key: "tab", kind: "write", label: "Tab", data: "\t" },
  { key: "ctrl", kind: "modifier", label: "Ctrl", modifier: "ctrl" },
  { key: "alt", kind: "modifier", label: "Alt", modifier: "meta" },
  { key: "ctrl-c", kind: "write", label: "^C", data: "\u0003" },
  { key: "up", kind: "write", label: "↑", data: "\u001b[A" },
  { key: "down", kind: "write", label: "↓", data: "\u001b[B" },
  { key: "left", kind: "write", label: "←", data: "\u001b[D" },
  { key: "right", kind: "write", label: "→", data: "\u001b[C" },
  { key: "pipe", kind: "write", label: "|", data: "|" },
  { key: "tilde", kind: "write", label: "~", data: "~" },
  { key: "slash", kind: "write", label: "/", data: "/" },
  { key: "clear", kind: "clear", label: "Clear" },
];

export function TermuxShellRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const {
    appearance,
    themeAppearance,
    themeId,
    setTerminalFontSize,
    themeVariables,
  } = useAppearancePreferences();

  const session = useLocalTermuxSession();
  const surfaceRef = useRef<TerminalSurfaceHandle>(null);
  const [pendingModifier, setPendingModifier] = useState<PendingModifier | null>(null);
  const [keyboardFocusRequest, setKeyboardFocusRequest] = useState(0);
  const [showSetup, setShowSetup] = useState(false);

  const isKeyboardVisible = useKeyboardState((state) => state.isVisible);
  const fontSize = appearance.terminalFontSize;
  const terminalTheme = useMemo(
    () => getMobileTerminalTheme(themeId, themeAppearance),
    [themeAppearance, themeId],
  );

  const isRunning = session.phase === "connected";
  const showTerminalSurface =
    !showSetup &&
    (session.phase === "connected" ||
      session.phase === "starting" ||
      (session.phase === "exited" && session.terminal.version > 0));

  const subtitle = (() => {
    switch (session.phase) {
      case "connected":
        return gt("Connected · 127.0.0.1:{port}", { port: session.port });
      case "starting":
        return gt("Starting Termux bridge…");
      case "exited":
        return session.exitCode !== null
          ? gt("Shell exited ({code})", { code: session.exitCode })
          : gt("Shell disconnected");
      case "error":
        return gt("Connection issue");
      case "idle":
        return session.status.installed && session.status.hasRunCommandPermission
          ? gt("Ready · Termux {version}", {
              version: session.status.termuxVersionName || "installed",
            })
          : gt("Setup required");
    }
  })();

  const handleBack = () => {
    KeyboardController.dismiss();
    if (navigation.canGoBack()) {
      navigation.goBack();
    }
  };

  const handlePaste = async () => {
    const text = await Clipboard.getStringAsync();
    if (!text) return;
    session.sendInput(encodeTerminalPaste(text));
  };

  const handleInput = (data: string) => {
    if (pendingModifier !== null) {
      const resolved = resolveModifiedTerminalInput({
        data,
        modifier: pendingModifier,
        hostPlatform: "linux",
      });
      setPendingModifier(null);
      if (resolved.kind === "paste") {
        void handlePaste();
        return;
      }
      session.sendInput(resolved.data);
      return;
    }
    session.sendInput(data);
  };

  const handleToolbarActionPress = (action: TermuxToolbarAction) => {
    if (action.kind === "modifier") {
      setPendingModifier((prev) => (prev === action.modifier ? null : action.modifier));
      return;
    }
    if (action.kind === "clear") {
      session.clearTerminal();
      session.sendInput("\u000c");
      return;
    }
    handleInput(action.data);
  };

  const handleCopySetupCommand = async () => {
    await Clipboard.setStringAsync(TERMUX_EXTERNAL_APPS_SETUP_COMMAND);
    Dialog.alert(
      gt("Copied setup command"),
      gt("Paste this once inside Termux to enable external app commands."),
    );
  };

  const handleDecreaseFontSize = () => {
    setTerminalFontSize(stepTerminalFontSize(fontSize, -1));
  };

  const handleIncreaseFontSize = () => {
    setTerminalFontSize(stepTerminalFontSize(fontSize, 1));
  };

  return (
    <>
      <AppBar
        title={gt("Termux Shell")}
        subtitle={subtitle}
        onBack={handleBack}
        menus={[
          {
            title: gt("Termux options"),
            icon: "terminal",
            status: subtitle,
            items: [
              {
                id: "termux-reconnect",
                title: isRunning ? gt("New shell session") : gt("Connect shell"),
                icon: "arrow.clockwise",
                onPress: () => {
                  setShowSetup(false);
                  void session.connect();
                },
              },
              {
                id: "termux-restart-bridge",
                title: gt("Restart Termux bridge"),
                icon: "bolt.circle",
                onPress: () => {
                  setShowSetup(false);
                  void session.connect({ forceRestartBridge: true });
                },
              },
              {
                id: "termux-start-server",
                title: session.isLocalhostConnected
                  ? gt("Start / reconnect localhost server")
                  : session.isConnectingLocalServer
                    ? gt("Connecting local T3 server…")
                    : gt("Start & add localhost server"),
                icon: "desktopcomputer",
                disabled: session.isConnectingLocalServer,
                onPress: () => {
                  void session.startLocalT3Server();
                },
              },
              {
                id: "termux-stop-server",
                title: gt("Stop local T3 server"),
                icon: "stop.fill",
                disabled: session.isConnectingLocalServer || !session.status.hasRunCommandPermission,
                onPress: () => {
                  void session.stopLocalT3Server();
                },
              },
              {
                id: "termux-toggle-setup",
                title: showSetup ? gt("Show terminal") : gt("Setup & status"),
                icon: "gearshape",
                onPress: () => setShowSetup((prev) => !prev),
              },
              {
                id: "termux-text-size",
                title: gt("Text size"),
                icon: "textformat.size",
                inline: true,
                items: [
                  {
                    id: "font-decrease",
                    title: gt("A- {size} pt", {
                      size: Math.max(
                        MIN_TERMINAL_FONT_SIZE,
                        fontSize - TERMINAL_FONT_SIZE_STEP,
                      ).toFixed(1),
                    }),
                    disabled: fontSize <= MIN_TERMINAL_FONT_SIZE,
                    onPress: handleDecreaseFontSize,
                  },
                  {
                    id: "font-increase",
                    title: gt("A+ {size} pt", {
                      size: Math.min(
                        MAX_TERMINAL_FONT_SIZE,
                        fontSize + TERMINAL_FONT_SIZE_STEP,
                      ).toFixed(1),
                    }),
                    disabled: fontSize >= MAX_TERMINAL_FONT_SIZE,
                    onPress: handleIncreaseFontSize,
                  },
                ],
              },
              {
                id: "termux-open-app",
                title: gt("Open Termux app"),
                icon: "arrow.up.right",
                disabled: !session.status.installed,
                onPress: () => {
                  openTermuxApp();
                },
              },
            ],
          },
        ]}
      />

      <ScreenContent>
        {showTerminalSurface ? (
          <View
            className="flex-1"
            style={{
              backgroundColor:
                Platform.OS === "android"
                  ? themeVariables["--color-card-alt"]
                  : terminalTheme.background,
              paddingTop: contentTopInset,
              paddingBottom: Platform.OS === "android" && !isKeyboardVisible ? insets.bottom : 0,
            }}
          >
            <View
              style={{
                flex: 1,
                paddingBottom: isKeyboardVisible ? TERMINAL_ACCESSORY_HEIGHT : 0,
              }}
            >
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  inset: 0,
                  backgroundColor: terminalTheme.background,
                }}
              />
              <TerminalSurface
                ref={surfaceRef}
                autoFocus
                readOnly={!isRunning}
                buffer={session.terminal.version === 0 ? null : ""}
                output={session.terminal.version === 0 ? null : session.terminal.output}
                fontSize={fontSize}
                grid={session.terminal.grid}
                isRunning={isRunning}
                keyboardFocusRequest={keyboardFocusRequest}
                onInput={handleInput}
                onPaste={(text) => session.sendInput(encodeTerminalPaste(text))}
                onResize={session.reportGridSize}
                style={{ flex: 1 }}
                terminalKey={session.terminalKey}
                theme={terminalTheme}
              />
            </View>

            {!isKeyboardVisible ? (
              <View className="min-h-14 flex-row items-center gap-2 bg-card-alt px-3">
                <Button
                  label={gt("Setup")}
                  size="compact"
                  tone="text"
                  onPress={() => setShowSetup(true)}
                />
                {session.phase === "exited" ? (
                  <Button
                    label={gt("Restart shell")}
                    size="compact"
                    tone="primary"
                    onPress={() => void session.connect()}
                  />
                ) : null}
                <View className="flex-1" />
                <IconButton
                  accessibilityLabel={gt("Show keyboard")}
                  disabled={!isRunning}
                  icon="keyboard"
                  onPress={() => {
                    setKeyboardFocusRequest((value) => value + 1);
                    surfaceRef.current?.focusKeyboard();
                  }}
                />
              </View>
            ) : (
              <KeyboardStickyView
                style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
                offset={{ closed: 0, opened: 0 }}
              >
                <View
                  className="border-t"
                  style={{
                    backgroundColor: terminalTheme.background,
                    borderTopColor: terminalTheme.border,
                    minHeight: TERMINAL_ACCESSORY_HEIGHT,
                  }}
                >
                  <ComposerToolbarRow
                    paddingBottom={TERMINAL_ACCESSORY_VERTICAL_PADDING}
                    paddingHorizontal={8}
                    paddingTop={TERMINAL_ACCESSORY_VERTICAL_PADDING}
                  >
                    <ComposerToolbarScroller
                      contentPaddingRight={2}
                      fadeOpaque={terminalTheme.background}
                      fadeTransparent={`${terminalTheme.background}00`}
                    >
                      {TERMUX_TOOLBAR_ACTIONS.map((action) => (
                        <ComposerToolbarButton
                          key={action.key}
                          active={
                            action.kind === "modifier" && pendingModifier === action.modifier
                          }
                          label={action.label}
                          maxWidth={120}
                          minWidth={action.label.length > 1 ? 52 : 42}
                          onPress={() => handleToolbarActionPress(action)}
                          showChevron={false}
                          textTransform={action.kind === "modifier" ? "uppercase" : "none"}
                        />
                      ))}
                    </ComposerToolbarScroller>
                    <ComposerToolbarButton
                      accessibilityLabel={gt("Paste", { $context: "verb" })}
                      icon={{ ios: "doc.on.clipboard", android: "content_paste" }}
                      onPress={() => void handlePaste()}
                      showChevron={false}
                    />
                    <ComposerToolbarButton
                      accessibilityLabel={gt("Dismiss keyboard")}
                      icon={{ ios: "keyboard.chevron.compact.down", android: "keyboard_hide" }}
                      onPress={() => KeyboardController.dismiss()}
                      showChevron={false}
                    />
                  </ComposerToolbarRow>
                </View>
              </KeyboardStickyView>
            )}
          </View>
        ) : (
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            showsVerticalScrollIndicator={false}
            className="flex-1 bg-screen"
            contentContainerClassName="gap-5 px-5 pt-4"
            contentContainerStyle={{
              paddingTop: contentTopInset + 16,
              paddingBottom: Math.max(insets.bottom, 18) + 24,
            }}
          >
            <View className="gap-2 rounded-2xl bg-card p-4">
              <Text className="text-base font-t3-semibold text-foreground">
                <T>Direct Termux Shell (Prototype)</T>
              </Text>
              <Text className="text-sm leading-5 text-foreground-muted">
                <T>
                  Starts a localhost PTY bridge invisibly via Termux’s RUN_COMMAND API and streams
                  the shell into T3 Code’s native terminal without switching apps.
                </T>
              </Text>
              {session.errorMessage ? (
                <View className="mt-2 rounded-xl bg-danger/10 p-3">
                  <Text className="text-sm text-danger">{session.errorMessage}</Text>
                </View>
              ) : null}
              {session.serverLaunchNotice ? (
                <View className="mt-2 rounded-xl bg-subtle p-3">
                  <Text className="text-sm text-foreground">{session.serverLaunchNotice}</Text>
                </View>
              ) : null}
              <View className="mt-2 flex-row flex-wrap gap-2">
                {!session.status.hasRunCommandPermission && session.status.installed ? (
                  <Button
                    label={gt("Grant Termux permission")}
                    tone="primary"
                    onPress={() => void session.requestPermission()}
                  />
                ) : (
                  <Button
                    label={
                      session.phase === "starting"
                        ? gt("Connecting…")
                        : gt("Launch Termux Shell")
                    }
                    tone="primary"
                    loading={session.phase === "starting"}
                    disabled={!session.status.supported || !session.status.installed}
                    onPress={() => {
                      setShowSetup(false);
                      void session.connect();
                    }}
                  />
                )}
                {session.terminal.version > 0 ? (
                  <Button
                    label={gt("Back to terminal")}
                    tone="secondary"
                    onPress={() => setShowSetup(false)}
                  />
                ) : null}
              </View>
            </View>

            <SettingsSection title={gt("Prerequisites")}>
              <SettingsRow
                icon="terminal"
                label={gt("Native Termux bridge")}
                value={
                  session.status.supported
                    ? gt("Available in this Android build")
                    : Platform.OS === "android"
                      ? gt("Rebuild Android app to link t3-termux-bridge")
                      : gt("Android only")
                }
                onPress={session.refreshStatus}
              />
              <SettingsRow
                icon="arrow.down.circle"
                label={gt("Termux package (com.termux)")}
                value={
                  session.status.installed
                    ? gt("Installed ({version})", {
                        version: session.status.termuxVersionName || "ok",
                      })
                    : gt("Not detected on this device")
                }
                onPress={() => {
                  if (session.status.installed) {
                    openTermuxApp();
                  } else {
                    session.refreshStatus();
                  }
                }}
              />
              <SettingsRow
                icon="exclamationmark.shield"
                label={gt("RUN_COMMAND permission")}
                value={
                  session.status.hasRunCommandPermission
                    ? gt("Granted")
                    : gt("Tap to request permission")
                }
                onPress={() => {
                  if (session.status.hasRunCommandPermission) {
                    openAppPermissionSettings();
                  } else {
                    void session.requestPermission();
                  }
                }}
              />
              <SettingsRow
                icon="doc.on.doc"
                label={gt("Allow external apps in Termux")}
                value={gt("Tap to copy one-time ~/.termux/termux.properties command")}
                onPress={() => void handleCopySetupCommand()}
              />
            </SettingsSection>

            <SettingsSection title={gt("Background actions")}>
              <SettingsSwitchRow
                icon="bolt.circle"
                label={gt("Auto-start & stop local T3 server")}
                subtitle={gt(
                  "Starts t3 in Termux when T3 Code opens and stops the managed server when T3 Code is closed.",
                )}
                value={session.autoManageServer}
                disabled={!session.status.supported}
                onValueChange={(nextValue) => {
                  void session.toggleAutoManageServer(nextValue);
                }}
              />
              <SettingsRow
                icon="desktopcomputer"
                label={
                  session.isLocalhostConnected
                    ? gt("Local T3 Code server (localhost)")
                    : gt("Start & connect local T3 Code server")
                }
                value={
                  session.isConnectingLocalServer
                    ? gt("Starting Termux server and pairing 127.0.0.1:3773…")
                    : session.isLocalhostConnected
                      ? gt("Tap to ensure running & reconnect on 127.0.0.1:3773")
                      : gt("Starts t3 in Termux and adds 127.0.0.1:3773 automatically")
                }
                disabled={
                  session.isConnectingLocalServer ||
                  !session.status.installed ||
                  !session.status.hasRunCommandPermission
                }
                onPress={() => void session.startLocalT3Server()}
              />
              <SettingsRow
                icon="stop.fill"
                label={gt("Stop local T3 Code server")}
                value={gt("Stops the T3 server and PTY bridge started by T3 Code in Termux")}
                disabled={
                  session.isConnectingLocalServer ||
                  !session.status.installed ||
                  !session.status.hasRunCommandPermission
                }
                onPress={() => void session.stopLocalT3Server()}
              />
              <SettingsRow
                icon="gearshape"
                label={gt("Android app settings")}
                value={gt("Manage permissions and battery optimization")}
                disabled={!session.status.supported}
                onPress={() => {
                  openAppPermissionSettings();
                }}
              />
            </SettingsSection>
          </ScrollView>
        )}
      </ScreenContent>
    </>
  );
}
