import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  listedOwnDeviceCandidate,
  type ListedOwnDeviceCandidate,
} from "@t3tools/client-runtime/device/own-device";
import {
  deviceToolUpdateOwnership,
  deviceToolUpdatePolicy,
  deviceToolVersionLabels,
} from "@t3tools/client-runtime/state/device";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, type RefObject } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { t3Platform } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { deviceEnvironment, useDeviceHubAccess } from "../../state/device.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, impactHaptic } from "../../ui/uikit.ts";
import { browserInk, RoundButton } from "../browser/BrowserChrome.tsx";
import { DeviceStreamWebView, type DeviceStreamRef } from "./DeviceStreamWebView.tsx";
import { createShakeDetector } from "./shakeDetector.ts";
import {
  selectedThreadDevicePreview,
  threadDevicePreviews,
  type ThreadDevicePreview,
} from "./threadDevicePreviews.ts";

let nextViewerId = 0;

export interface DevicePreviewInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly deviceKey?: string | undefined;
  readonly onClose: () => void;
  readonly onMaximize: (deviceKey: string | null) => void;
}

/** apps/mobile's DevicePreviewRouteScreen: live iOS Simulator / Android Emulator stream with shake-to-toggle controls. */
export function DevicePreviewScreen(props?: { readonly inspector?: DevicePreviewInspectorProps }) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadDevicePreview"];
  const inspector = props?.inspector;
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const deviceKey = inspector !== undefined ? inspector.deviceKey : routeParams.deviceKey;
  const onClose = () => (inspector !== undefined ? inspector.onClose() : navigation.goBack());
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("top", "left", "right");
  const focused = useIsFocused();
  const foreground = useAppForeground();

  const [selectedKey, setSelectedKey] = useState<string | null>(deviceKey ?? null);
  const [inputConnected, setInputConnected] = useState(false);
  const [streamAttempt, setStreamAttempt] = useState(0);
  const [shuttingDown, setShuttingDown] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  // Kept as state: returning to the app remounts the stream, which must not restart the mirror.
  const [ownDeviceKey, setOwnDeviceKey] = useState<string | null>(null);
  const [mirroredOwnKey, setMirroredOwnKey] = useState<string | null>(null);
  const streamRef = useRef<DeviceStreamRef>(null);

  const stateAtom = deviceEnvironment.state({ environmentId, input: {} });
  const stateResult = useAtomValue(stateAtom);
  const refreshState = useAtomRefresh(stateAtom);
  const stateData = AsyncResult.getOrElse(stateResult, () => null);
  const stateError =
    stateResult._tag === "Failure" ? String(Cause.squash(stateResult.cause)) : null;

  const previews = threadDevicePreviews(stateData, threadId);
  const preview = selectedThreadDevicePreview(previews, selectedKey);

  // The last listed name is kept: a listing can omit a device for one refresh while its session
  // and stream live on, and dropping the name would reload the stream page.
  const [listedOwnCandidate, setListedOwnCandidate] = useState<ListedOwnDeviceCandidate | null>(
    null,
  );
  const nextOwnCandidate = listedOwnDeviceCandidate(
    listedOwnCandidate,
    preview?.key,
    preview?.ownDeviceCandidate,
  );
  if (nextOwnCandidate !== listedOwnCandidate) setListedOwnCandidate(nextOwnCandidate);
  const onInputConnected = (connected: boolean) => {
    setInputConnected(connected);
    if (!connected) setControlsVisible(true);
  };

  useEffect(() => {
    if (focused && stateData !== null && previews.length === 0) {
      if (inspector !== undefined) inspector.onClose();
      else navigation.goBack();
    }
  }, [focused, stateData, previews.length, navigation, inspector]);

  useEffect(() => {
    if (!focused || !foreground) return;
    const shaken = createShakeDetector();
    const platform = t3Platform();
    platform.setAccelerometerListener((x, y, z, timestamp) => {
      if (!shaken({ x, y, z, timestamp })) return;
      impactHaptic();
      setControlsVisible((visible) => !visible);
    });
    return () => {
      platform.setAccelerometerListener(undefined);
    };
  }, [focused, foreground]);

  const shutDownDevice = async () => {
    if (!preview || shuttingDown) return;
    setShuttingDown(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      deviceEnvironment.shutdown,
      {
        environmentId,
        input: {
          hostId: preview.session.hostId,
          deviceId: preview.session.deviceId,
          platform: preview.session.platform,
        },
      },
      { reportFailure: false },
    ).finally(() => setShuttingDown(false));
    if (result._tag === "Failure") {
      alert(mNow(msg("Could not shut down device")), String(Cause.squash(result.cause)));
    }
  };

  const host = stateData?.hosts.find((candidate) => candidate.id === preview?.session.hostId);
  const menuItems = [
    ...(previews.length > 1
      ? previews.map((device) => ({
          id: `device:${device.key}`,
          title: device.name,
          subtitle: device.description,
          group: m(msg({ context: "device list heading" })`Devices`),
          on: device.key === preview?.key,
        }))
      : []),
    ...(stateData?.hosts
      .filter(
        (candidate) =>
          stateData.supportsHostRetry && stateData.hostStatuses[candidate.id]?.status === "failed",
      )
      .map((candidate) => ({
        id: `retry:${candidate.id}`,
        title: m(msg`Retry ${{ host: candidate.label }}`),
        icon: "arrow.clockwise",
        group: "",
        on: false,
      })) ?? []),
    ...(stateData?.supportsToolInspection
      ? [
          {
            id: "check-device-tools",
            title: m(msg("Check device tool versions")),
            icon: "arrow.clockwise",
            group: "",
            on: false,
          },
        ]
      : []),
    {
      id: "device-tools",
      title: m(msg("Device tool versions")),
      icon: "info.circle",
      group: "",
      on: false,
    },
    {
      id: "reload",
      title: m(msg("Reload stream")),
      icon: "arrow.clockwise",
      group: "",
      on: false,
      disabled: !preview || shuttingDown,
    },
    ...(preview?.session.platform === "android"
      ? [
          {
            id: "back",
            title: m(msg({ context: "Android back button" })`Back`),
            icon: "arrow.left",
            group: "",
            on: false,
            disabled: !inputConnected,
          },
        ]
      : []),
    {
      id: "app-switcher",
      title: m(msg("App switcher")),
      icon: "square.on.square",
      group: "",
      on: false,
      disabled: !inputConnected,
    },
    ...(preview?.session.platform === "ios"
      ? [
          {
            id: "rotate",
            title: m(msg("Rotate device")),
            icon: "arrow.clockwise",
            group: "",
            on: false,
            disabled: !inputConnected,
          },
        ]
      : []),
    {
      id: "shutdown",
      title: shuttingDown ? m(msg("Shutting down…")) : m(msg("Shut down device")),
      icon: "power",
      group: "",
      on: false,
      destructive: true,
      disabled: !preview || shuttingDown,
    },
  ];

  const handleMenuSelect = (id: string) => {
    if (id.startsWith("device:")) {
      const next = id.slice("device:".length);
      setSelectedKey(next);
      if (inspector === undefined) navigation.setParams({ deviceKey: next });
      return;
    }
    if (id.startsWith("retry:")) {
      const retryHostId = id.slice("retry:".length);
      void runAtomCommand(appAtomRegistry, deviceEnvironment.list, {
        environmentId,
        input: { retryHostId },
      });
      return;
    }
    switch (id) {
      case "check-device-tools":
        void runAtomCommand(appAtomRegistry, deviceEnvironment.list, {
          environmentId,
          input: { inspectOnly: true },
        });
        return;
      case "device-tools":
        alert(
          mNow(msg("Device tool versions")),
          mNow(deviceToolUpdateOwnership) +
            "\n\n" +
            deviceToolUpdatePolicy(host?.tools, mNow) +
            "\n\n" +
            deviceToolVersionLabels(host?.tools, mNow).join("\n") +
            "\n" +
            (host?.toolInspectionError ??
              stateData?.hostStatuses[preview?.session.hostId ?? ""]?.detail ??
              ""),
        );
        return;
      case "reload":
        setInputConnected(false);
        setStreamAttempt((attempt) => attempt + 1);
        return;
      case "back":
        streamRef.current?.back();
        return;
      case "app-switcher":
        streamRef.current?.appSwitcher();
        return;
      case "rotate":
        streamRef.current?.rotate();
        return;
      case "shutdown":
        void shutDownDevice();
        return;
    }
  };

  const { ink, scheme } = browserInk(theme.sheet);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      {preview && focused && foreground && ownDeviceKey === preview.key ? (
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
          <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
            {m(
              msg(
                "This looks like the device you're using. Mirroring it here sends its screen and your touches back into this app, which can freeze it.",
              ),
            )}
          </Text>
          <Button
            label={m(msg("Mirror anyway"))}
            tone="secondary"
            onPress={() => {
              setMirroredOwnKey(preview.key);
              setOwnDeviceKey(null);
            }}
          />
        </View>
      ) : preview && focused && foreground ? (
        <OpenDevicePreview
          key={`${preview.key}:${streamAttempt}`}
          environmentId={environmentId}
          preview={preview}
          streamRef={streamRef}
          onInputConnected={onInputConnected}
          ownDeviceCandidate={
            mirroredOwnKey !== preview.key && listedOwnCandidate?.key === preview.key
              ? listedOwnCandidate.name
              : undefined
          }
          onOwnDevice={() => setOwnDeviceKey(preview.key)}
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
          {stateError ? (
            <>
              <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
                {stateError}
              </Text>
              <Button label={m(msg("Retry"))} tone="secondary" onPress={refreshState} />
            </>
          ) : focused && foreground ? (
            <ActivityIndicator />
          ) : null}
        </View>
      )}
      {controlsVisible ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
          }}
        >
          {inputConnected ? (
            <Pressable
              onPress={() => setControlsVisible(false)}
              layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              style={{ background: "rgba(0,0,0,0.3)" }}
            />
          ) : null}
          <View
            layout={{
              paddingTop: Math.max(insets.top, 12),
              paddingLeft: insets.left + 12,
              paddingRight: insets.right + 12,
            }}
          >
            <GlassSurface
              cornerRadius={28}
              layout={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 6 }}
            >
              <RoundButton icon="xmark" ink={ink} scheme={scheme} onPress={onClose} />
              <Text
                fontSize={15}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={1}
                iosRenderer="label"
                textAlign="center"
                layout={{ flex: 1 }}
              >
                {preview?.name ?? m(msg({ context: "screen title" })`Devices`)}
              </Text>
              {inspector !== undefined ? (
                <RoundButton
                  icon="arrow.up.left.and.arrow.down.right"
                  ink={ink}
                  scheme={scheme}
                  onPress={() => inspector.onMaximize(preview?.key ?? selectedKey)}
                />
              ) : null}
              <RoundButton
                icon="house"
                ink={inputConnected ? ink : theme.muted}
                scheme={scheme}
                onPress={inputConnected ? () => streamRef.current?.home() : undefined}
              />
              <RoundButton icon="ellipsis" ink={ink} scheme={scheme}>
                <MenuOverlay
                  accessibilityTitle={m(msg("Device options"))}
                  items={menuItems}
                  onSelect={handleMenuSelect}
                />
              </RoundButton>
            </GlassSurface>
          </View>
        </View>
      ) : (
        <View
          layout={{
            position: "absolute",
            top: Math.max(insets.top, 12),
            alignSelf: "center",
          }}
        >
          <GlassSurface
            cornerRadius={28}
            layout={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 6 }}
          >
            <RoundButton icon="xmark" ink={ink} scheme={scheme} onPress={onClose} />
            <RoundButton
              icon="chevron.down"
              ink={ink}
              scheme={scheme}
              onPress={() => setControlsVisible(true)}
            />
          </GlassSurface>
        </View>
      )}
    </View>
  );
}

function OpenDevicePreview({
  environmentId,
  preview,
  streamRef,
  onInputConnected,
  ownDeviceCandidate,
  onOwnDevice,
}: {
  readonly environmentId: EnvironmentId;
  readonly preview: ThreadDevicePreview;
  readonly streamRef: RefObject<DeviceStreamRef | null>;
  readonly onInputConnected: (connected: boolean) => void;
  readonly ownDeviceCandidate: string | undefined;
  readonly onOwnDevice: () => void;
}) {
  const { session, serveSimOnly } = preview;
  const theme = useTheme();
  const m = useMessages();
  const [viewer] = useState(() => `nitro-device-viewer-${++nextViewerId}-${Date.now()}`);
  const { access, error, refresh } = useDeviceHubAccess(environmentId, session.hostId, viewer);
  return access ? (
    <DeviceStreamWebView
      ref={streamRef}
      access={access}
      platform={session.platform}
      deviceId={session.deviceId}
      serveSimOnly={serveSimOnly}
      ownDeviceCandidate={ownDeviceCandidate}
      colors={{
        background: theme.sheet,
        foreground: theme.foreground,
        muted: theme.muted,
        buttonBackground: theme.secondaryFill,
        buttonForeground: theme.secondaryFillForeground,
        buttonBorder: theme.border,
      }}
      onUnauthorized={refresh}
      onInputConnected={onInputConnected}
      onOwnDevice={onOwnDevice}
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
      {error ? (
        <>
          <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
            {error}
          </Text>
          <Button label={m(msg("Retry"))} tone="secondary" onPress={refresh} />
        </>
      ) : (
        <>
          <ActivityIndicator />
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Connecting to device..."))}
          </Text>
        </>
      )}
    </View>
  );
}
