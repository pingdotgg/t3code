import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMachineLocalUrlHost } from "@t3tools/shared/hostClassification";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as resolveNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  type TunnelFailureCause,
  type TunnelNavigation,
  TunnelWebView,
  type TunnelWebViewRef,
} from "../../ui/TunnelWebView.tsx";
import { alert } from "../../ui/uikit.ts";
import { BrowserChrome, browserInk, RoundButton } from "./BrowserChrome.tsx";
import { localPreviewUrlForDevice } from "./browserTabs.ts";

export interface LocalPreviewInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly url: string;
  readonly onClose: () => void;
  readonly onMaximize: (url: string) => void;
}

/**
 * apps/mobile's LocalPreviewRouteScreen: another environment's localhost page rendered by this
 * device's own webview, through the environment's preview tunnel.
 */
export function LocalPreviewScreen(props?: { readonly inspector?: LocalPreviewInspectorProps }) {
  const navigation = useNavigation();
  const routeParams = useRoute().params as DetailRoutes["ThreadLocalPreview"];
  const inspector = props?.inspector;
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const url = inspector?.url ?? routeParams.url;
  const m = useMessages();
  const theme = useTheme();
  const initialUrl = forDevice(url);
  const environmentLabel =
    useAtomValue(
      environmentPresentations.presentationAtom(environmentId),
      (presentation) => presentation?.entry.target.label,
    ) ?? m(msg({ context: "stands in for an environment name in a sentence" })`the environment`);
  const tunnelOff = useEnvironmentPreviewTunnelOff(environmentId);
  const webView = useRef<TunnelWebViewRef>(null);
  const [requested, setRequested] = useState(initialUrl);
  const [page, setPage] = useState<TunnelNavigation | null>(null);
  const [failed, setFailed] = useState(false);
  const [failureCause, setFailureCause] = useState<TunnelFailureCause | undefined>(undefined);
  const accessUnavailable = useRef(false);
  const [debug, setDebug] = useState("");
  const [unsupported, setUnsupported] = useState<string | null>(null);
  // After a failed load the webview reports no URL, so the address stays on the one asked for.
  const current = (!failed && page?.url) || requested;

  const open = (value: string) => {
    const normalized = normalizedOrNull(value);
    const next = normalized === null ? null : forDevice(normalized);
    if (next === null) {
      alert(
        resolveNow(msg("Could not open this address")),
        resolveNow(msg("Enter an http or https URL.")),
      );
      return;
    }
    accessUnavailable.current = false;
    setFailed(false);
    setFailureCause(undefined);
    setRequested(next);
    webView.current?.loadUrl(next);
  };
  const retry = () => {
    accessUnavailable.current = false;
    setFailed(false);
    setFailureCause(undefined);
    webView.current?.reload();
  };
  const pageColor = failed || tunnelOff || unsupported !== null ? null : page?.pageColor || null;

  const notice = tunnelOff
    ? {
        title: m(msg`${{ environment: environmentLabel }} doesn't share its localhost`),
        detail: m(
          msg(
            "The preview tunnel is off there, so its local servers only open in the streamed browser.",
          ),
        ),
      }
    : unsupported !== null
      ? {
          title: m(msg("This device can't open localhost pages")),
          detail: m(
            msg`${{ reason: unsupported }} You can still use the streamed browser for this tab.`,
          ),
        }
      : failed
        ? {
            title:
              failureCause === "outdated"
                ? m(msg`Update T3 Code on ${{ environment: environmentLabel }}`)
                : failureCause === "environment"
                  ? m(msg`Not connected to ${{ environment: environmentLabel }}`)
                  : m(msg`Can't reach ${{ host: hostOf(current) }}`),
            detail:
              failureCause === "outdated"
                ? m(
                    msg`${{ environment: environmentLabel }} runs a version of T3 Code that can't open its localhost pages on this device. Update it there, then try again.`,
                  )
                : failureCause === "environment"
                  ? m(
                      msg`Pages on ${{ environment: environmentLabel }}’s localhost load through its connection. Try again once it reconnects.`,
                    )
                  : failureCause === "port"
                    ? m(
                        msg`Nothing is listening on port ${{ port: portOf(current) }} on ${{ environment: environmentLabel }}. Start the server there, then try again.`,
                      )
                    : m(msg("This page couldn't load. Try again.")),
            retry: true,
          }
        : null;

  const { ink, scheme } = browserInk(pageColor || theme.sheetSolid);

  return (
    <BrowserChrome
      bar={{
        url: current,
        editable: true,
        canGoBack: page?.canGoBack ?? false,
        onClose: () => (inspector !== undefined ? inspector.onClose() : navigation.goBack()),
        onBack: () => {
          accessUnavailable.current = false;
          webView.current?.goBack();
        },
        onReload: retry,
        onSubmit: open,
        pageColor,
        ...(inspector === undefined
          ? {}
          : {
              trailing: (
                <RoundButton
                  icon="arrow.up.left.and.arrow.down.right"
                  ink={ink}
                  scheme={scheme}
                  onPress={() => inspector.onMaximize(current)}
                />
              ),
            }),
      }}
    >
      <TunnelWebView
        key={environmentId}
        ref={webView}
        layout={{ flex: 1 }}
        environmentId={environmentId}
        url={initialUrl}
        onNavigationChange={(next) => {
          if (next.loading) {
            setFailed(false);
            setFailureCause(undefined);
          }
          setPage(next);
        }}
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
      {notice === null ? null : (
        // Opaque, so the webview's own error page never shows through.
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            paddingLeft: 32,
            paddingRight: 32,
          }}
          style={{ background: theme.sheet }}
        >
          <Text
            fontSize={17}
            fontWeight="semibold"
            color={theme.foreground}
            textAlign="center"
            numberOfLines={0}
          >
            {notice.title}
          </Text>
          <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
            {notice.detail}
          </Text>
          {"retry" in notice ? (
            <Button label={m(msg("Try again"))} tone="secondary" onPress={retry} />
          ) : null}
          {"retry" in notice && debug ? (
            <Text fontSize={12} color={theme.muted} textAlign="center" numberOfLines={0}>
              {debug}
            </Text>
          ) : null}
        </View>
      )}
    </BrowserChrome>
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
