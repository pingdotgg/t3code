import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { msg, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { m } from "../../i18n/messages";
import { useEnvironmentPreviewTunnelOff } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { BrowserChrome } from "./BrowserBar";
import { localPreviewUrlForDevice } from "./browserTabs";
import {
  TunnelWebView,
  type TunnelFailureCause,
  type TunnelNavigation,
  type TunnelWebViewRef,
} from "./TunnelWebView";

type LocalPreviewRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly url: string;
}>;

export function LocalPreviewRouteScreen({ route }: LocalPreviewRouteScreenProps) {
  const navigation = useNavigation();
  return (
    <LocalPreviewScreen
      environmentId={EnvironmentId.make(route.params.environmentId)}
      url={route.params.url}
      onClose={() => navigation.goBack()}
    />
  );
}

/**
 * Another environment's localhost page rendered by this device's own webview, full screen or, with
 * `onMaximize`, in the inspector pane.
 */
export function LocalPreviewScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
  readonly onClose: () => void;
  readonly onMaximize?: (url: string) => void;
}) {
  const { environmentId, onMaximize } = props;
  const gt = useGT();
  const initialUrl = forDevice(props.url);
  const environmentLabel =
    useEnvironments().presentationById.get(environmentId)?.entry.target.label ??
    gt("the environment", { $context: "stands in for an environment name in a sentence" });
  const { themeVariables } = useAppearancePreferences();
  const tunnelOff = useEnvironmentPreviewTunnelOff(environmentId);
  const webView = useRef<TunnelWebViewRef>(null);
  const [requested, setRequested] = useState(initialUrl);
  const [page, setPage] = useState<TunnelNavigation | null>(null);
  const [failed, setFailed] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [cause, setCause] = useState<TunnelFailureCause | undefined>(undefined);
  const outdated = cause === "outdated";
  const [debug, setDebug] = useState<string | undefined>(undefined);
  const [unsupported, setUnsupported] = useState<string | null>(null);
  // After a failed load the webview reports no URL, so the address stays on the one asked for.
  const current = (!failed && page?.url) || requested;

  const open = (value: string) => {
    const normalized = normalizedOrNull(value);
    const next = normalized === null ? null : forDevice(normalized);
    if (next === null) {
      Dialog.alert(m(msg("Could not open this address")), m(msg("Enter an http or https URL.")));
      return;
    }
    setFailed(false);
    setRequested(next);
    void webView.current?.loadUrl(next);
  };
  const retry = () => {
    setFailed(false);
    void webView.current?.reload();
  };
  const back = () => void webView.current?.goBack();
  const canGoBack = page?.canGoBack ?? false;
  const pageColor = failed || tunnelOff || unsupported !== null ? null : page?.pageColor || null;

  return (
    // Full screen spans the Duo's rail, so it insets its own sides; the pane is inset already.
    <SafeAreaView
      edges={onMaximize ? [] : ["left", "right"]}
      style={{ flex: 1, backgroundColor: pageColor ?? themeVariables["--color-sheet-solid"] }}
    >
      <BrowserChrome
        scrollsUnderBar
        inPane={onMaximize !== undefined}
        holdExpanded={failed}
        bar={{
          url: current,
          editable: true,
          canGoBack,
          onClose: props.onClose,
          onBack: back,
          onReload: retry,
          onSubmit: open,
          onMaximize: onMaximize ? () => onMaximize(current) : undefined,
          pageColor,
        }}
      >
        {({ topInset, onScrollDirection }) => (
          <>
            <TunnelWebView
              key={environmentId}
              ref={webView}
              className="flex-1"
              environmentId={environmentId}
              url={initialUrl}
              topInset={topInset}
              onNavigationChange={(next) => {
                if (next.loading) setFailed(false);
                setPage(next);
              }}
              onScrollDirection={onScrollDirection}
              onAccess={(available) => setDisconnected(!available)}
              onLoadError={(failure) => {
                if (failure.unsupported) return setUnsupported(failure.description);
                // A link to another port fails with that port's address, not the one typed earlier.
                if (failure.url) setRequested(failure.url);
                setDebug(failure.debug);
                // Without a cause, a refused tunnel request reported through onAccess stands in.
                if (failure.cause) setDisconnected(failure.cause === "environment");
                setCause(failure.cause);
                setFailed(true);
              }}
            />
            {tunnelOff ? (
              <View
                className="absolute inset-0 items-center justify-center"
                style={{ backgroundColor: themeVariables["--color-sheet-solid"] }}
              >
                <View className="w-full max-w-md">
                  <EmptyState
                    variant="plain"
                    title={gt("{environment} doesn't share its localhost", {
                      environment: environmentLabel,
                    })}
                    detail={gt(
                      "The preview tunnel is off there, so its local servers only open in the streamed browser.",
                    )}
                  />
                </View>
              </View>
            ) : unsupported !== null ? (
              <View
                className="absolute inset-0 items-center justify-center"
                style={{ backgroundColor: themeVariables["--color-sheet-solid"] }}
              >
                <View className="w-full max-w-md">
                  <EmptyState
                    variant="plain"
                    title={gt("This device can't open localhost pages")}
                    detail={gt("{reason} You can still use the streamed browser for this tab.", {
                      reason: unsupported,
                    })}
                  />
                </View>
              </View>
            ) : failed ? (
              // Opaque, so the webview's own error page never shows through the sheet color.
              <View
                className="absolute inset-0 items-center justify-center"
                style={{ backgroundColor: themeVariables["--color-sheet-solid"] }}
              >
                <View className="w-full max-w-md">
                  <EmptyState
                    variant="plain"
                    title={
                      outdated
                        ? gt("Update T3 Code on {environment}", { environment: environmentLabel })
                        : disconnected
                          ? gt("Not connected to {environment}", { environment: environmentLabel })
                          : gt("Can't reach {host}", { host: hostOf(current) })
                    }
                    detail={
                      outdated
                        ? gt(
                            "{environment} runs a version of T3 Code that can't open its localhost pages on this device. Update it there, then try again.",
                            { environment: environmentLabel },
                          )
                        : disconnected
                          ? gt(
                              "Pages on {environment}’s localhost load through its connection. Try again once it reconnects.",
                              { environment: environmentLabel },
                            )
                          : cause === "port"
                            ? gt(
                                "Nothing is listening on port {port} on {environment}. Start the server there, then try again.",
                                { port: portOf(current), environment: environmentLabel },
                              )
                            : cause === "device"
                              ? gt(
                                  "The page never left this device, so {environment} didn't see it. Try again.",
                                  { environment: environmentLabel },
                                )
                              : gt("The page didn't load from {environment}. Try again.", {
                                  environment: environmentLabel,
                                })
                    }
                    actionLabel={gt("Try again")}
                    onAction={retry}
                  />
                  {debug ? (
                    <AppText
                      selectable
                      className="px-6 text-center font-mono text-xs text-foreground-muted"
                    >
                      {debug}
                    </AppText>
                  ) : null}
                </View>
              </View>
            ) : null}
          </>
        )}
      </BrowserChrome>
    </SafeAreaView>
  );
}

function portOf(value: string): string {
  try {
    const url = new URL(value);
    return url.port || (url.protocol === "https:" ? "443" : "80");
  } catch {
    return "?";
  }
}

function hostOf(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

// A route URL that is not a web address opens the preview empty, ready for one to be typed.
function forDevice(url: string): string {
  return localPreviewUrlForDevice(url) ?? "";
}

function normalizedOrNull(value: string): string | null {
  try {
    return normalizePreviewUrl(value);
  } catch {
    return null;
  }
}
