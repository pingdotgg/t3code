import { useNavigation } from "@react-navigation/native";
import { wrappedUsageIntro, type WrappedPlayback } from "@t3tools/client-runtime/state/wrapped";
import { buildWrappedStoryModel, type WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, StatusBar, useWindowDimensions, View } from "react-native";
import Animated, { Easing, FadeIn } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { UsageAccessCard } from "../usage/UsageAccessCard";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWrapped } from "../../state/wrapped";
import { T3HorizonCover, wrappedShellPalette } from "./WrappedHorizonVisuals";
import wrappedBundle from "./wrappedWebBundle.generated.json";

const WRAPPED_YEAR = 2026;
const GABRIEL_EASE = Easing.bezier(0.22, 1, 0.36, 1);

function resolveLocalTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function escapeInlineScript(value: string): string {
  return value.replaceAll("</script", "<\\/script").replaceAll("<!--", "<\\!--");
}

function buildWrappedHtml(
  model: WrappedStoryModel,
  insets: { readonly top: number; readonly bottom: number },
  appearance: "light" | "dark",
): string {
  const modelJson = escapeInlineScript(JSON.stringify(model));
  const insetsJson = escapeInlineScript(JSON.stringify(insets));
  const appearanceJson = JSON.stringify(appearance);
  const bg = appearance === "light" ? "#F3F0E8" : "#0B0D12";
  const bundleJs = escapeInlineScript(wrappedBundle.js);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
  <style>
    html,body,#root{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${bg};-webkit-user-select:none;user-select:none}
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    window.onerror=function(m,s,l,c,e){document.body.style.cssText='color:#fff;padding:48px 16px;font:12px monospace;white-space:pre-wrap';document.body.textContent='ERR: '+m+'\\n'+(e&&e.stack||'');};
    window.__WRAPPED_MODEL__=${modelJson};window.__WRAPPED_INSETS__=${insetsJson};window.__WRAPPED_APPEARANCE__=${appearanceJson};
  </script>
  <script>${bundleJs}</script>
</body>
</html>`;
}

async function sharePngDataUrl(dataUrl: string, filename: string): Promise<void> {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return;
  const base64 = dataUrl.slice(commaIdx + 1);
  const dir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  if (!dir) return;
  const safeName =
    filename.replace(/[^a-zA-Z0-9._-]/g, "_") || `t3-code-wrapped-${WRAPPED_YEAR}.png`;
  const targetUri = `${dir}${safeName}`;
  await FileSystem.writeAsStringAsync(targetUri, base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(targetUri, { mimeType: "image/png" });
  }
}

function deduplicateMachines<
  T extends {
    readonly label: string;
    readonly isConnected: boolean;
    readonly summary: unknown;
  },
>(machines: readonly T[]): readonly T[] {
  const rank = (m: T) => (m.summary !== null ? 3 : m.isConnected ? 2 : 1);
  const byLabel = new Map<string, T>();
  for (const machine of machines) {
    const key = machine.label.trim().toLowerCase();
    const existing = byLabel.get(key);
    if (!existing || rank(machine) > rank(existing)) {
      byLabel.set(key, machine);
    }
  }
  return Array.from(byLabel.values()).sort(
    (a, b) => a.label.trim().length - b.label.trim().length || a.label.localeCompare(b.label),
  );
}

function WrappedLoadedRunner({
  live,
  appearance,
  onStatusBarTone,
  onClose,
}: {
  readonly live: ReturnType<typeof useWrapped>;
  readonly appearance: "light" | "dark";
  readonly onStatusBarTone: (dark: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const shell = wrappedShellPalette(appearance);
  const insets = useSafeAreaInsets();
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const m = useMessages();
  const [playback, setPlayback] = useState<WrappedPlayback | null>(null);
  const [ignoredOffline, setIgnoredOffline] = useState(false);

  const totalCount = live.environments.length;
  const connectedCount = live.environments.filter((env) => env.isConnected).length;
  const failedCount = live.environments.filter((env) => env.isConnected && env.hasError).length;
  const readyCount = connectedCount - failedCount;
  const leftOutCount = totalCount - connectedCount + (readyCount > 0 ? failedCount : 0);
  const anyFailedLeftOut = readyCount > 0 && failedCount > 0;

  if (!playback && !live.isPending && leftOutCount > 0 && !ignoredOffline) {
    const offlineCount = leftOutCount;
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "space-between",
          backgroundColor: shell.bg,
          paddingHorizontal: 24,
          paddingTop: insets.top + 16,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <StatusBar barStyle={shell.statusBar} />
        <View
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
        >
          <Text style={{ color: shell.ink, fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close Wrapped`}
            onPress={onClose}
            hitSlop={12}
          >
            <Text style={{ color: shell.dim, fontSize: 15, fontWeight: "600" }}>
              <T>Back</T>
            </Text>
          </Pressable>
        </View>
        <View style={{ gap: 10 }}>
          <Text
            className="font-t3-bold"
            style={{ color: shell.ink, fontSize: 38, letterSpacing: -1 }}
          >
            {offlineCount === 1 ? (
              <T>One machine</T>
            ) : (
              <T>
                <Var>{offlineCount}</Var> machines
              </T>
            )}
          </Text>
          <Text
            className="font-t3-bold"
            style={{ color: shell.accent, fontSize: 38, letterSpacing: -1 }}
          >
            {anyFailedLeftOut ? <T>unavailable.</T> : <T>offline.</T>}
          </Text>
          <Text style={{ color: shell.dim, fontSize: 16 }}>
            <T>
              <Var>{readyCount}</Var> of <Var>{totalCount}</Var> machines ready.
            </T>
          </Text>
          <View style={{ marginTop: 16, flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
            {connectedCount > 0 ? (
              <Button
                label={gt`View available stats`}
                tone="primary"
                onPress={() => setIgnoredOffline(true)}
              />
            ) : null}
            <Button
              label={gt`Reconnect`}
              tone={connectedCount > 0 ? "secondary" : "primary"}
              onPress={() => {
                for (const env of live.environments) {
                  if (!env.isConnected || env.hasError) {
                    void retryNow(env.environmentId);
                  }
                }
              }}
            />
          </View>
        </View>
        <View />
      </View>
    );
  }

  if (!playback && !live.playback) {
    if (!live.isPending && totalCount > 0) {
      const deniedDiagnostics = live.environments.every(
        (env) => !env.isConnected || !env.canReadDiagnostics,
      );
      return (
        <View
          style={{
            flex: 1,
            justifyContent: "space-between",
            backgroundColor: shell.bg,
            paddingHorizontal: 24,
            paddingTop: insets.top + 16,
            paddingBottom: insets.bottom + 24,
          }}
        >
          <StatusBar barStyle={shell.statusBar} />
          <View
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
          >
            <Text style={{ color: shell.ink, fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close Wrapped`}
              onPress={onClose}
              hitSlop={12}
            >
              <Text style={{ color: shell.dim, fontSize: 15, fontWeight: "600" }}>
                <T>Back</T>
              </Text>
            </Pressable>
          </View>
          <View style={{ gap: 8 }}>
            <Text className="font-t3-bold" style={{ color: shell.ink, fontSize: 38 }}>
              <T>Could not load</T>
            </Text>
            <Text className="font-t3-bold" style={{ color: shell.accent, fontSize: 38 }}>
              <T>Wrapped.</T>
            </Text>
            <Text style={{ color: shell.dim, fontSize: 16, marginTop: 8 }}>
              {deniedDiagnostics ? (
                <T>Diagnostics access is required to view Wrapped.</T>
              ) : (
                <T>Check your environment connection and try again.</T>
              )}
            </Text>
          </View>
          <View />
        </View>
      );
    }
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: 16,
          backgroundColor: shell.bg,
          paddingHorizontal: 24,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        }}
      >
        <StatusBar barStyle={shell.statusBar} />
        <AppActivityIndicator />
        <Text style={{ color: shell.dim, fontSize: 15, fontWeight: "500" }}>
          <T>Reading your year...</T>
        </Text>
      </View>
    );
  }

  if (!playback) {
    setPlayback(live.playback);
    return null;
  }
  if (playback.prompts.length > 0) {
    return (
      <ScreenScrollView
        className="flex-1 bg-screen"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: insets.top + 20,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <UsageAccessCard
          prompts={playback.prompts}
          intro={m(wrappedUsageIntro)}
          onContinue={async (grants) => setPlayback(await playback.continueWith(grants))}
        />
      </ScreenScrollView>
    );
  }
  const model = buildWrappedStoryModel(playback.summary);
  if (model.isEmpty) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "space-between",
          backgroundColor: shell.bg,
          paddingHorizontal: 24,
          paddingTop: insets.top + 16,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <StatusBar barStyle={shell.statusBar} />
        <View
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
        >
          <Text style={{ color: shell.ink, fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close Wrapped`}
            onPress={onClose}
            hitSlop={12}
          >
            <Text style={{ color: shell.dim, fontSize: 15, fontWeight: "600" }}>
              <T>Back</T>
            </Text>
          </Pressable>
        </View>
        <View style={{ gap: 6 }}>
          <Text className="font-t3-bold" style={{ color: shell.ink, fontSize: 40 }}>
            <T>No prompts</T>
          </Text>
          <Text className="font-t3-bold" style={{ color: shell.accent, fontSize: 40 }}>
            <T>yet.</T>
          </Text>
          <Text style={{ color: shell.dim, fontSize: 16, marginTop: 8 }}>
            <T>Start a thread to get going.</T>
          </Text>
        </View>
        <View />
      </View>
    );
  }

  return (
    <WrappedWebViewStage
      model={model}
      appearance={appearance}
      topInset={insets.top}
      bottomInset={insets.bottom}
      onStatusBarTone={onStatusBarTone}
      onClose={onClose}
    />
  );
}

interface WrappedWebViewMessage {
  readonly type?: string;
  readonly dataUrl?: string;
  readonly filename?: string;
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
  model,
  appearance,
  topInset,
  bottomInset,
  onStatusBarTone,
  onClose,
}: {
  readonly model: WrappedStoryModel;
  readonly appearance: "light" | "dark";
  readonly topInset: number;
  readonly bottomInset: number;
  readonly onStatusBarTone: (dark: boolean) => void;
  readonly onClose: () => void;
}) {
  const shell = wrappedShellPalette(appearance);
  const [fileUri, setFileUri] = useState<string | null>(null);
  const [isDarkSlide, setIsDarkSlide] = useState(appearance === "dark");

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
    const uri = `${dir}t3-wrapped-${model.year}-${appearance}-${bundleVersion}.html`;
    const html = buildWrappedHtml(model, { top: topInset, bottom: bottomInset }, appearance);
    void FileSystem.writeAsStringAsync(uri, html, {
      encoding: FileSystem.EncodingType.UTF8,
    }).then(() => {
      if (active) setFileUri(uri);
    });
    return () => {
      active = false;
    };
  }, [model, topInset, bottomInset, appearance, bundleVersion]);

  const handleMessage = (event: WebViewMessageEvent) => {
    const payload = parseWrappedWebViewMessage(event.nativeEvent.data);
    if (!payload) return;
    if (payload.type === "close") {
      onClose();
    } else if (payload.type === "tone" && typeof payload.dark === "boolean") {
      setIsDarkSlide(payload.dark);
    } else if (payload.type === "share-png" && payload.dataUrl) {
      void sharePngDataUrl(
        payload.dataUrl,
        payload.filename ?? `t3-code-wrapped-${WRAPPED_YEAR}.png`,
      );
    }
  };

  if (!fileUri) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: shell.bg,
        }}
      >
        <StatusBar barStyle={shell.statusBar} />
        <AppActivityIndicator />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: shell.bg }}>
      <StatusBar barStyle={isDarkSlide ? "light-content" : "dark-content"} />
      <WebView
        originWhitelist={["*"]}
        source={{ uri: fileUri }}
        allowFileAccess
        allowFileAccessFromFileURLs
        allowUniversalAccessFromFileURLs
        allowingReadAccessToURL={FileSystem.cacheDirectory ?? undefined}
        style={{ flex: 1, backgroundColor: shell.bg }}
        containerStyle={{ flex: 1, backgroundColor: shell.bg }}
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

export function WrappedRouteScreen() {
  const gt = useGT();
  const { colorScheme } = useControlTheme();
  const appearance: "light" | "dark" = colorScheme === "light" ? "light" : "dark";
  const shell = wrappedShellPalette(appearance);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const live = useWrapped(WRAPPED_YEAR, resolveLocalTimeZone());
  const machines = deduplicateMachines(live.environments);
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const [started, setStarted] = useState(false);
  const [statusBarDark, setStatusBarDark] = useState(appearance === "dark");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sync native stack statusBarStyle with active Wrapped screen tone on iOS
  useEffect(() => {
    const dark = started ? statusBarDark : appearance === "dark";
    navigation.setOptions({ statusBarStyle: dark ? "light" : "dark" });
  }, [navigation, started, statusBarDark, appearance]);

  const connected = machines.filter((machine) => machine.isConnected);
  const offline = machines.filter((machine) => !machine.isConnected);
  const handleClose = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
    }
  };

  if (started) {
    return (
      <WrappedLoadedRunner
        live={live}
        appearance={appearance}
        onStatusBarTone={setStatusBarDark}
        onClose={handleClose}
      />
    );
  }

  return (
    <View
      style={{
        flex: 1,
        justifyContent: "space-between",
        backgroundColor: shell.bg,
        paddingTop: insets.top + 14,
        paddingBottom: insets.bottom + 24,
      }}
    >
      <StatusBar barStyle={shell.statusBar} />

      <View />

      <Animated.View entering={FadeIn.duration(650).easing(GABRIEL_EASE)}>
        <T3HorizonCover year={WRAPPED_YEAR} width={width} appearance={appearance} />

        <View style={{ paddingHorizontal: 24, marginTop: 8, gap: 4, alignItems: "flex-end" }}>
          {machines.map((machine) => (
            <Text
              key={machine.environmentId}
              numberOfLines={1}
              style={{
                color: machine.isConnected ? shell.ready : shell.muted,
                fontSize: 14,
                fontWeight: "500",
              }}
            >
              {machine.label}
            </Text>
          ))}
        </View>
      </Animated.View>

      <View
        style={{
          paddingHorizontal: 24,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Button label={gt`Back`} tone="secondary" onPress={handleClose} />

          {offline.length > 0 ? (
            <Button
              label={gt`Reconnect`}
              tone="secondary"
              onPress={() => {
                for (const machine of offline) {
                  void retryNow(machine.environmentId);
                }
              }}
            />
          ) : null}
        </View>

        <Button
          label={gt`Get my year`}
          tone="primary"
          disabled={connected.length === 0}
          onPress={() => setStarted(true)}
        />
      </View>
    </View>
  );
}
