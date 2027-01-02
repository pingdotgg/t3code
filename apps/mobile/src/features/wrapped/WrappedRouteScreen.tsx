import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  connectableWrappedEnvironments,
  deduplicateWrappedEnvironments,
  WRAPPED_START as START,
  type WrappedMachineStatus,
  wrappedWebDocument,
} from "@t3tools/client-runtime/state/wrapped";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { WRAPPED_MIN_PROMPTS, type WrappedReport } from "@t3tools/shared/wrappedReport";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { T, useGT, useLocale } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Alert, Pressable, ScrollView, StatusBar, useWindowDimensions, View } from "react-native";
import Animated, { Easing, FadeIn } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useConnectionController } from "../connection/useConnectionController";
import { environmentCatalog } from "../../connection/catalog";
import { mediaLibraryKind, saveToMediaLibrary } from "../../lib/saveToMediaLibrary";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWrapped } from "../../state/wrapped";
import { markWrappedOpened } from "../../state/wrapped-notice";
import { UsageAccessCard } from "../usage/UsageAccessCard";
import { T3Reflection } from "./WrappedHorizonVisuals";
import wrappedBundle from "./wrappedWebBundle.generated.json";

const EASE = Easing.bezier(0.22, 1, 0.36, 1);

/** The app's button in the slide's colors. */
function SlideButton(props: {
  readonly label: string;
  readonly primary?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-12 items-center justify-center rounded-full px-6 active:opacity-70"
      style={{
        backgroundColor: props.primary ? START.accent : "rgba(28,16,54,0.1)",
        opacity: props.disabled ? 0.45 : 1,
      }}
    >
      <Text
        className="font-t3-medium"
        style={{ color: props.primary ? "#FFFFFF" : START.ink, fontSize: 16 }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

async function writePng(dataUrl: string, filename: string): Promise<string> {
  const uri = `${FileSystem.cacheDirectory ?? ""}${filename}`;
  await FileSystem.writeAsStringAsync(uri, dataUrl.slice(dataUrl.indexOf(",") + 1), {
    encoding: FileSystem.EncodingType.Base64,
  });
  return uri;
}

async function savePng(dataUrl: string, filename: string): Promise<void> {
  // Photos may still be reading the previous card, so each save writes its own file.
  const uri = await writePng(dataUrl, `${uuidv4()}-${filename}`);
  try {
    await saveToMediaLibrary(uri, "image/png", filename);
  } finally {
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
  }
}

interface WrappedWebViewMessage {
  readonly type?: string;
  readonly dataUrl?: string;
  readonly dark?: boolean;
}

function parseWrappedWebViewMessage(raw: string): WrappedWebViewMessage | null {
  try {
    return JSON.parse(raw) as WrappedWebViewMessage;
  } catch {
    return null;
  }
}

function WrappedWebViewStage({
  report,
  appearance,
  topInset,
  bottomInset,
  onStatusBarTone,
  onClose,
}: {
  readonly report: WrappedReport;
  readonly appearance: "light" | "dark";
  readonly topInset: number;
  readonly bottomInset: number;
  readonly onStatusBarTone: (dark: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [fileUri, setFileUri] = useState<string | null>(null);
  const [isDarkSlide, setIsDarkSlide] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sync native stack statusBarStyle with active WebView slide contrast
  useEffect(() => {
    onStatusBarTone(isDarkSlide);
  }, [isDarkSlide, onStatusBarTone]);

  const bundleVersion = wrappedBundle.js.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- write standalone HTML bundle to cache dir so Android/iOS WebView loads via file:// without Binder IPC limits
  useEffect(() => {
    let active = true;
    const dir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
    if (!dir) return;
    const uri = `${dir}t3-wrapped-${report.year}-${appearance}-${locale}-${bundleVersion}.html`;
    const html = wrappedWebDocument({
      bundle: wrappedBundle,
      report,
      appearance,
      locale,
      background: START.bg,
      insets: { top: topInset, bottom: bottomInset },
      savesImages: mediaLibraryKind("image/png") !== null,
    });
    void FileSystem.writeAsStringAsync(uri, html, {
      encoding: FileSystem.EncodingType.UTF8,
    }).then(() => {
      if (active) setFileUri(uri);
    });
    return () => {
      active = false;
    };
  }, [report, topInset, bottomInset, appearance, locale, bundleVersion]);

  const filename = `t3-code-wrapped-${report.year}.png`;
  const handleMessage = (event: WebViewMessageEvent) => {
    const payload = parseWrappedWebViewMessage(event.nativeEvent.data);
    if (!payload) return;
    if (payload.type === "close") {
      onClose();
    } else if (payload.type === "tone" && typeof payload.dark === "boolean") {
      setIsDarkSlide(payload.dark);
    } else if (payload.type === "share-png" && payload.dataUrl) {
      void writePng(payload.dataUrl, filename)
        .then((uri) => Sharing.shareAsync(uri, { mimeType: "image/png" }))
        .catch(() => Alert.alert(gt`Could not share file`));
    } else if (payload.type === "save-png" && payload.dataUrl) {
      void savePng(payload.dataUrl, filename).catch(() => Alert.alert(gt`Could not save image`));
    }
  };

  if (!fileUri) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: START.bg,
        }}
      >
        <StatusBar barStyle="dark-content" />
        <AppActivityIndicator />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: START.bg }}>
      <StatusBar barStyle={isDarkSlide ? "light-content" : "dark-content"} />
      <WebView
        originWhitelist={["*"]}
        source={{ uri: fileUri }}
        allowFileAccess
        allowingReadAccessToURL={FileSystem.cacheDirectory ?? undefined}
        style={{ flex: 1, backgroundColor: START.bg }}
        containerStyle={{ flex: 1, backgroundColor: START.bg }}
        bounces={false}
        overScrollMode="never"
        scrollEnabled={false}
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        javaScriptEnabled
        domStorageEnabled
        onMessage={handleMessage}
      />
    </View>
  );
}

/** The account's other T3 Connect machines, and adding them without leaving Wrapped. */
function useConnectableMachines(live: ReturnType<typeof useWrapped>) {
  const { relayEnvironments, relayDiscovery, connectRelayEnvironment, refreshRelayEnvironments } =
    useConnectionController();
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  const [connectingIds, setConnectingIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set());

  const refreshOnOpen = useEffectEvent(() => {
    if (!relayDiscovery.isRefreshing) void refreshRelayEnvironments();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- look for the account's machines once Wrapped opens signed in
  useEffect(() => {
    if (signedIn) refreshOnOpen();
  }, [signedIn]);

  const connect = async (machine: RelayClientEnvironmentRecord) => {
    setConnectingIds((ids) => new Set([...ids, machine.environmentId]));
    await connectRelayEnvironment(machine);
    setConnectingIds((ids) => new Set([...ids].filter((id) => id !== machine.environmentId)));
  };
  return {
    machines: signedIn ? connectableWrappedEnvironments(live.environments, relayEnvironments) : [],
    connectingIds,
    connect: (machine: RelayClientEnvironmentRecord) => void connect(machine),
  };
}

export function WrappedRouteScreen() {
  const gt = useGT();
  const { colorScheme } = useControlTheme();
  const appearance: "light" | "dark" = colorScheme === "light" ? "light" : "dark";
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const live = useWrapped();
  const machines = deduplicateWrappedEnvironments(live.environments);
  const connectable = useConnectableMachines(live);
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  // The story keeps the report it started with, whatever connects while it plays.
  const [playing, setPlaying] = useState<WrappedReport | null>(null);
  const [declined, setDeclined] = useState<ReadonlySet<string>>(() => new Set());
  const [statusBarDark, setStatusBarDark] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a deep link or /wrapped opens this screen without the Usage card
  useEffect(() => {
    markWrappedOpened();
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sync native stack statusBarStyle with active Wrapped screen tone on iOS
  useEffect(() => {
    const dark = playing !== null && statusBarDark;
    navigation.setOptions({ statusBarStyle: dark ? "light" : "dark" });
  }, [navigation, playing, statusBarDark]);

  const isBusy = live.isPending || connectable.connectingIds.size > 0;
  const hasStory = playing !== null && playing.prompts >= WRAPPED_MIN_PROMPTS;
  // Another computer can still bring enough, and there is no report while one is being read.
  const isTooFew =
    playing !== null && live.report !== null && live.report.prompts < WRAPPED_MIN_PROMPTS;
  const unread = machines.filter(({ status }) => status === "offline" || status === "failed");
  const notes: Record<WrappedMachineStatus, string | null> = {
    ready: null,
    loading: gt`reading…`,
    offline: gt`offline`,
    outdated: gt`update T3 Code there`,
    denied: gt`no access to its history`,
    failed: gt`could not be read`,
  };
  const handleClose = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
    }
  };

  const reconnect = () => {
    for (const { environmentId, status } of unread) {
      void retryNow(environmentId);
      if (status === "failed") {
        appAtomRegistry.refresh(serverEnvironment.wrappedHistory({ environmentId, input: {} }));
      }
    }
  };

  if (hasStory) {
    return (
      <WrappedWebViewStage
        report={playing}
        appearance={appearance}
        topInset={insets.top}
        bottomInset={insets.bottom}
        onStatusBarTone={setStatusBarDark}
        onClose={handleClose}
      />
    );
  }

  if (live.accessPrompts.length > 0) {
    return (
      <ScrollView
        className="flex-1 bg-sheet"
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          paddingHorizontal: 16,
          paddingTop: insets.top + 14,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <UsageAccessCard
          prompts={live.accessPrompts}
          declined={declined}
          setDeclined={setDeclined}
        />
        <View className="mt-6">
          <Button label={gt`Back`} fullWidth onPress={handleClose} />
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      alwaysBounceVertical={false}
      style={{ flex: 1, backgroundColor: START.bg }}
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: "space-between",
        gap: 24,
        paddingTop: insets.top + 14,
        paddingBottom: insets.bottom + 24,
      }}
    >
      <StatusBar barStyle="dark-content" />

      <Text
        className="font-t3-bold"
        style={{
          color: START.ink,
          fontSize: 48,
          lineHeight: 50,
          letterSpacing: -2.2,
          maxWidth: 310,
          paddingHorizontal: 24,
        }}
      >
        {isTooFew ? <T>Not enough prompts.</T> : <T>Your year in T3 Code.</T>}
      </Text>

      <Animated.View entering={FadeIn.duration(650).easing(EASE)}>
        <T3Reflection width={width} />

        <View style={{ paddingHorizontal: 24, marginTop: 16, gap: 4, alignItems: "flex-start" }}>
          {machines.map((machine) => (
            <Text
              key={machine.environmentId}
              numberOfLines={1}
              style={{
                color: machine.status === "ready" ? START.ink : START.dim,
                fontSize: 14,
                fontWeight: "500",
              }}
            >
              {machine.label}
              {notes[machine.status] ? ` · ${notes[machine.status]}` : null}
            </Text>
          ))}
          {connectable.machines.map((machine) => {
            const connecting = connectable.connectingIds.has(machine.environmentId);
            return (
              <Pressable
                key={machine.environmentId}
                accessibilityRole="button"
                accessibilityLabel={gt`Connect ${{ machine: machine.label }}`}
                accessibilityState={{ busy: connecting, disabled: connecting }}
                disabled={connecting}
                hitSlop={{ left: 24, right: 24 }}
                className="min-h-11 flex-row items-center gap-2 active:opacity-65"
                onPress={() => connectable.connect(machine)}
              >
                <Text
                  numberOfLines={1}
                  className="flex-shrink"
                  style={{ color: START.dim, fontSize: 14, fontWeight: "500" }}
                >
                  {machine.label}
                </Text>
                <Text style={{ color: START.accent, fontSize: 14, fontWeight: "600" }}>
                  {connecting ? <T>Connecting…</T> : <T>Connect</T>}
                </Text>
              </Pressable>
            );
          })}
          <Pressable
            accessibilityRole="button"
            hitSlop={{ left: 24, right: 24 }}
            className="min-h-11 justify-center active:opacity-65"
            onPress={() => navigation.navigate("SettingsEnvironments")}
          >
            <Text style={{ color: START.accent, fontSize: 14, fontWeight: "600" }}>
              <T>Connect devices</T>
            </Text>
          </Pressable>
        </View>
      </Animated.View>

      <View
        style={{
          paddingHorizontal: 24,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <SlideButton label={gt`Back`} onPress={handleClose} />

          {unread.length > 0 ? <SlideButton label={gt`Reconnect`} onPress={reconnect} /> : null}

          {live.isLoading && !isBusy && !isTooFew && live.report !== null ? (
            <SlideButton label={gt`Start anyway`} onPress={() => setPlaying(live.report)} />
          ) : null}
        </View>

        <View style={{ marginLeft: "auto" }}>
          {isTooFew ? null : machines.length === 0 && connectable.machines.length > 0 ? (
            <SlideButton
              label={gt`Connect all`}
              primary
              disabled={connectable.connectingIds.size > 0}
              onPress={() => connectable.machines.forEach(connectable.connect)}
            />
          ) : (
            <SlideButton
              label={isBusy || live.isLoading ? gt`Reading your year…` : gt`Start`}
              primary
              disabled={isBusy || live.isLoading || live.report === null}
              onPress={() => setPlaying(live.report)}
            />
          )}
        </View>
      </View>
    </ScrollView>
  );
}
