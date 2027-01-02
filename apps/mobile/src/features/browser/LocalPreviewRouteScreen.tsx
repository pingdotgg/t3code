import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMachineLocalUrlHost } from "@t3tools/shared/hostClassification";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { useMessages, msg, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";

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
  const m = useMessages();
  const { environmentId, onMaximize } = props;
  const gt = useGT();
  const initialUrl = forDevice(props.url);
  const environmentLabel =
    useEnvironments().presentationById.get(environmentId)?.entry.target.label ??
    gt({ context: "stands in for an environment name in a sentence" })`the environment`;
  const { themeVariables } = useAppearancePreferences();
  const tunnelOff = useEnvironmentPreviewTunnelOff(environmentId);
  const webView = useRef<TunnelWebViewRef>(null);
  const [requested, setRequested] = useState(initialUrl);
  const [page, setPage] = useState<TunnelNavigation | null>(null);
  const [failed, setFailed] = useState(false);
  const [failureCause, setFailureCause] = useState<TunnelFailureCause | undefined>(undefined);
  const accessUnavailable = useRef(false);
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
    accessUnavailable.current = false;
    setFailed(false);
    setFailureCause(undefined);
    setRequested(next);
    void webView.current?.loadUrl(next);
  };
  const retry = () => {
    accessUnavailable.current = false;
    setFailed(false);
    setFailureCause(undefined);
    void webView.current?.reload();
  };
  const back = () => {
    accessUnavailable.current = false;
    void webView.current?.goBack();
  };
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
                if (next.loading) {
                  setFailed(false);
                  setFailureCause(undefined);
                }
                setPage(next);
              }}
              onScrollDirection={onScrollDirection}
              onAccess={(available) => {
                accessUnavailable.current = !available;
              }}
              onLoadError={(failure) => {
                if (failure.unsupported) return setUnsupported(failure.description);
                const failedUrl = failure.url || requested;
                // A link to another port fails with that port's address, not the one typed earlier.
                if (failure.url) setRequested(failure.url);
                setDebug(failure.debug);
                // Only loopback URLs go through the tunnel; ignore stale tunnel causes for other hosts.
                const tunnelCause =
                  failure.cause ?? (accessUnavailable.current ? "environment" : undefined);
                accessUnavailable.current = false;
                setFailureCause(isTunnelUrl(failedUrl) ? tunnelCause : undefined);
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
                    title={gt`${{ environment: environmentLabel }} doesn't share its localhost`}
                    detail={gt`The preview tunnel is off there, so its local servers only open in the streamed browser.`}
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
                    title={gt`This device can't open localhost pages`}
                    detail={gt`${{ reason: unsupported }} You can still use the streamed browser for this tab.`}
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
                      failureCause === "outdated"
                        ? gt`Update T3 Code on ${{ environment: environmentLabel }}`
                        : failureCause === "environment"
                          ? gt`Not connected to ${{ environment: environmentLabel }}`
                          : gt`Can't reach ${{ host: hostOf(current) }}`
                    }
                    detail={
                      failureCause === "outdated"
                        ? gt`${{ environment: environmentLabel }} runs a version of T3 Code that can't open its localhost pages on this device. Update it there, then try again.`
                        : failureCause === "environment"
                          ? gt`Pages on ${{ environment: environmentLabel }}’s localhost load through its connection. Try again once it reconnects.`
                          : failureCause === "port"
                            ? gt`Nothing is listening on port ${{ port: portOf(current) }} on ${{ environment: environmentLabel }}. Start the server there, then try again.`
                            : gt`This page couldn't load. Try again.`
                    }
                    actionLabel={gt`Try again`}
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

function isTunnelUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && isMachineLocalUrlHost(url.hostname);
  } catch {
    return false;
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
