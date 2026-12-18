import { useNavigation } from "@react-navigation/native";
import { buildWrappedStoryModel, type WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { T, useGT, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, StatusBar, useWindowDimensions, View } from "react-native";
import Animated, { Easing, FadeIn } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWrapped, useWrappedMachines } from "../../state/wrapped";
import { PALETTE, T3HorizonCover } from "./WrappedHorizonVisuals";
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
): string {
  const modelJson = escapeInlineScript(JSON.stringify(model));
  const insetsJson = escapeInlineScript(JSON.stringify(insets));
  const bundleJs = escapeInlineScript(wrappedBundle.js);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
  <style>
    html,body,#root{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0B0D12;-webkit-user-select:none;user-select:none}
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    window.onerror=function(m,s,l,c,e){document.body.style.cssText='color:#fff;padding:48px 16px;font:12px monospace;white-space:pre-wrap';document.body.textContent='ERR: '+m+'\\n'+(e&&e.stack||'');};
    window.__WRAPPED_MODEL__=${modelJson};window.__WRAPPED_INSETS__=${insetsJson};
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

function WrappedLoadedRunner({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const live = useWrapped(WRAPPED_YEAR, resolveLocalTimeZone());
  const [ignoredOffline, setIgnoredOffline] = useState(false);

  const totalCount = live.environments.length;
  const connectedCount = live.environments.filter((env) => env.isConnected).length;
  const failedCount = live.environments.filter((env) => env.isConnected && env.hasError).length;
  const readyCount = connectedCount - failedCount;
  const leftOutCount = totalCount - connectedCount + (readyCount > 0 ? failedCount : 0);
  const anyFailedLeftOut = readyCount > 0 && failedCount > 0;

  if (leftOutCount > 0 && !ignoredOffline) {
    const offlineCount = leftOutCount;
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "space-between",
          backgroundColor: PALETTE.ink,
          paddingHorizontal: 24,
          paddingTop: insets.top + 16,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <StatusBar barStyle="light-content" />
        <View
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
        >
          <Text style={{ color: "#F4EFE6", fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close Wrapped`}
            onPress={onClose}
            hitSlop={12}
          >
            <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "600" }}>
              <T>Back</T>
            </Text>
          </Pressable>
        </View>
        <View style={{ gap: 10 }}>
          <Text style={{ color: "#F4EFE6", fontSize: 38, fontWeight: "800", letterSpacing: -1 }}>
            {offlineCount === 1 ? (
              <T>One machine</T>
            ) : (
              <T>
                <Var>{offlineCount}</Var> machines
              </T>
            )}
          </Text>
          <Text
            style={{ color: PALETTE.indigo, fontSize: 38, fontWeight: "800", letterSpacing: -1 }}
          >
            {anyFailedLeftOut ? <T>unavailable.</T> : <T>offline.</T>}
          </Text>
          <Text style={{ color: "rgba(244,239,230,0.66)", fontSize: 16 }}>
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

  if (live.isPending || live.merged === null) {
    if (!live.isPending && totalCount > 0) {
      const deniedDiagnostics = live.environments.every(
        (env) => !env.isConnected || !env.canReadDiagnostics,
      );
      return (
        <View
          style={{
            flex: 1,
            justifyContent: "space-between",
            backgroundColor: PALETTE.ink,
            paddingHorizontal: 24,
            paddingTop: insets.top + 16,
            paddingBottom: insets.bottom + 24,
          }}
        >
          <StatusBar barStyle="light-content" />
          <View
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
          >
            <Text style={{ color: "#F4EFE6", fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close Wrapped`}
              onPress={onClose}
              hitSlop={12}
            >
              <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "600" }}>
                <T>Back</T>
              </Text>
            </Pressable>
          </View>
          <View style={{ gap: 8 }}>
            <Text style={{ color: "#F4EFE6", fontSize: 38, fontWeight: "800" }}>
              <T>Could not load</T>
            </Text>
            <Text style={{ color: PALETTE.indigo, fontSize: 38, fontWeight: "800" }}>
              <T>Wrapped.</T>
            </Text>
            <Text style={{ color: "rgba(244,239,230,0.66)", fontSize: 16, marginTop: 8 }}>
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
          backgroundColor: PALETTE.ink,
          paddingHorizontal: 24,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        }}
      >
        <StatusBar barStyle="light-content" />
        <AppActivityIndicator />
        <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "500" }}>
          <T>Reading your year...</T>
        </Text>
      </View>
    );
  }

  const model = buildWrappedStoryModel(live.merged);
  if (model.isEmpty) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "space-between",
          backgroundColor: PALETTE.ink,
          paddingHorizontal: 24,
          paddingTop: insets.top + 16,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <StatusBar barStyle="light-content" />
        <View
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
        >
          <Text style={{ color: "#F4EFE6", fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close Wrapped`}
            onPress={onClose}
            hitSlop={12}
          >
            <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "600" }}>
              <T>Back</T>
            </Text>
          </Pressable>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: "#F4EFE6", fontSize: 40, fontWeight: "800" }}>
            <T>No prompts</T>
          </Text>
          <Text style={{ color: PALETTE.indigo, fontSize: 40, fontWeight: "800" }}>
            <T>yet.</T>
          </Text>
          <Text style={{ color: "rgba(244,239,230,0.66)", fontSize: 16, marginTop: 8 }}>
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
      topInset={insets.top}
      bottomInset={insets.bottom}
      onClose={onClose}
    />
  );
}

interface WrappedWebViewMessage {
  readonly type?: string;
  readonly dataUrl?: string;
  readonly filename?: string;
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
  topInset,
  bottomInset,
  onClose,
}: {
  readonly model: WrappedStoryModel;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly onClose: () => void;
}) {
  const [fileUri, setFileUri] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- write standalone HTML bundle to cache dir so Android/iOS WebView loads via file:// without Binder IPC limits
  useEffect(() => {
    let active = true;
    const dir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
    if (!dir) return;
    const uri = `${dir}t3-wrapped-${model.year}.html`;
    const html = buildWrappedHtml(model, { top: topInset, bottom: bottomInset });
    void FileSystem.writeAsStringAsync(uri, html, {
      encoding: FileSystem.EncodingType.UTF8,
    }).then(() => {
      if (active) setFileUri(uri);
    });
    return () => {
      active = false;
    };
  }, [model, topInset, bottomInset]);

  const handleMessage = (event: WebViewMessageEvent) => {
    const payload = parseWrappedWebViewMessage(event.nativeEvent.data);
    if (!payload) return;
    if (payload.type === "close") {
      onClose();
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
          backgroundColor: PALETTE.ink,
        }}
      >
        <StatusBar barStyle="light-content" />
        <AppActivityIndicator />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: PALETTE.ink }}>
      <StatusBar barStyle="light-content" />
      <WebView
        originWhitelist={["*"]}
        source={{ uri: fileUri }}
        allowFileAccess
        allowFileAccessFromFileURLs
        allowUniversalAccessFromFileURLs
        allowingReadAccessToURL={FileSystem.cacheDirectory ?? undefined}
        style={{ flex: 1, backgroundColor: PALETTE.ink }}
        containerStyle={{ flex: 1, backgroundColor: PALETTE.ink }}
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
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const machines = useWrappedMachines();
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const [started, setStarted] = useState(false);

  const connected = machines.filter((machine) => machine.isConnected);
  const offline = machines.filter((machine) => !machine.isConnected);
  const handleClose = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
    }
  };

  if (started) {
    return <WrappedLoadedRunner onClose={handleClose} />;
  }

  return (
    <View
      style={{
        flex: 1,
        justifyContent: "space-between",
        backgroundColor: PALETTE.ink,
        paddingTop: insets.top + 14,
        paddingBottom: insets.bottom + 24,
      }}
    >
      <StatusBar barStyle="light-content" />

      <View />

      <Animated.View entering={FadeIn.duration(650).easing(GABRIEL_EASE)}>
        <T3HorizonCover year={WRAPPED_YEAR} width={width} />

        <View style={{ paddingHorizontal: 24, marginTop: 8, gap: 4, alignItems: "flex-end" }}>
          {machines.map((machine) => (
            <Text
              key={machine.environmentId}
              numberOfLines={1}
              style={{
                color: machine.isConnected ? "rgba(244,239,230,0.88)" : "rgba(244,239,230,0.42)",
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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close Wrapped`}
            onPress={handleClose}
            hitSlop={10}
          >
            <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "600" }}>
              <T>Back</T>
            </Text>
          </Pressable>

          {offline.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                for (const machine of offline) {
                  void retryNow(machine.environmentId);
                }
              }}
              hitSlop={10}
            >
              <Text style={{ color: PALETTE.indigo, fontSize: 15, fontWeight: "600" }}>
                <T>Reconnect</T>
              </Text>
            </Pressable>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          disabled={connected.length === 0}
          onPress={() => setStarted(true)}
          style={{
            paddingHorizontal: 22,
            paddingVertical: 13,
            borderRadius: 12,
            backgroundColor: connected.length > 0 ? PALETTE.indigo : "rgba(129,140,248,0.3)",
          }}
        >
          <Text style={{ color: "#0B0D12", fontSize: 15, fontWeight: "700" }}>
            <T>Get my year</T>
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
