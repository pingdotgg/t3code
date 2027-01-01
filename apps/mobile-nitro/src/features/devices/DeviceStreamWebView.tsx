import type { DeviceStreamStatus } from "@t3tools/client-runtime/device/stream";
import { isMarked, type Marked } from "@t3tools/client-runtime/errors";
import type { DevicePasteDelivery } from "@t3tools/contracts/device";
import { msg } from "gt-i18n";
import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { m, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { type RunScript, WebView } from "../../ui/WebView.tsx";
import deviceStreamScript from "./deviceStream.generated.ts";
import {
  deviceStreamBaseUrl,
  deviceStreamDocument,
  deviceStreamMessage,
  type DeviceStreamConfiguration,
} from "./deviceStreamDocument.ts";

/** Resolves a status detail the WebView left marked, including marked values inside it. */
function streamDetailText(detail: Marked, resolve: MessageResolver): string {
  if (typeof detail === "string") return detail;
  return resolve({
    ...detail,
    values: Object.fromEntries(
      Object.entries(detail.values).map(([name, value]) => [
        name,
        typeof value === "object" && isMarked(value) ? streamDetailText(value, resolve) : value,
      ]),
    ),
  });
}

export interface DeviceStreamRef {
  readonly home: () => void;
  readonly back: () => void;
  readonly appSwitcher: () => void;
  readonly rotate: () => void;
}

type NativeStreamBridge = {
  readonly ref?: Ref<DeviceStreamRef>;
  readonly onUnauthorized: () => void;
  readonly onInputConnected: (connected: boolean) => void;
  /** Pastes through the device's host, for a host whose input socket cannot carry text. */
  readonly pasteText: (text: string) => Promise<DevicePasteDelivery>;
};

export function DeviceStreamWebView({
  ref,
  access,
  platform,
  deviceId,
  serveSimOnly,
  colors,
  onUnauthorized,
  onInputConnected,
  pasteText,
}: Omit<DeviceStreamConfiguration, "labels"> & NativeStreamBridge) {
  const resolve = useMessages();
  const [attempt, setAttempt] = useState(0);
  const processRetried = useRef(false);
  const configuration = JSON.stringify({
    access,
    platform,
    deviceId,
    ...(serveSimOnly ? { serveSimOnly: true } : {}),
    colors,
    labels: {
      screen:
        platform === "ios"
          ? resolve(msg("iOS Simulator screen"))
          : resolve(msg("Android Emulator screen")),
      reconnectingControls: resolve(msg("Reconnecting device controls...")),
    },
  } satisfies DeviceStreamConfiguration);

  return (
    <DeviceStreamDocumentView
      key={`${attempt}:${configuration}`}
      ref={ref}
      configuration={configuration}
      baseUrl={deviceStreamBaseUrl(Platform.OS, platform, access.httpBase)}
      background={colors.background}
      onUnauthorized={onUnauthorized}
      onInputConnected={onInputConnected}
      pasteText={pasteText}
      onRetry={() => {
        processRetried.current = false;
        setAttempt((current) => current + 1);
        onUnauthorized();
      }}
      onStreaming={() => {
        processRetried.current = false;
      }}
      onRecoverProcess={() => {
        if (processRetried.current) return false;
        processRetried.current = true;
        setAttempt((current) => current + 1);
        onUnauthorized();
        return true;
      }}
    />
  );
}

function DeviceStreamDocumentView(
  props: NativeStreamBridge & {
    readonly configuration: string;
    readonly baseUrl: string;
    readonly background: string;
    readonly onRetry: () => void;
    readonly onStreaming: () => void;
    readonly onRecoverProcess: () => boolean;
  },
) {
  const { configuration, baseUrl, background, onRetry, onRecoverProcess, ref } = props;
  const theme = useTheme();
  const resolve = useMessages();
  const run = useRef<RunScript | null>(null);
  const active = useRef(false);
  const failed = useRef(false);
  const bootstrapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [status, setStatus] = useState<DeviceStreamStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });

  const clearBootstrapTimer = () => {
    if (bootstrapTimer.current === null) return;
    clearTimeout(bootstrapTimer.current);
    bootstrapTimer.current = null;
  };

  const fail = (message: string) => {
    if (!active.current || failed.current) return;
    failed.current = true;
    clearBootstrapTimer();
    handlers.current.onInputConnected(false);
    run.current?.("window.T3DeviceStream?.stop();");
    setError(message);
    setStatus("error");
  };
  const failRef = useRef(fail);
  useLayoutEffect(() => {
    failRef.current = fail;
  });

  useLayoutEffect(() => {
    active.current = true;
    handlers.current.onInputConnected(false);
    bootstrapTimer.current = setTimeout(
      () => failRef.current(m(msg("Device viewer could not start. Reconnect to try again."))),
      15_000,
    );
    return () => {
      if (bootstrapTimer.current !== null) clearTimeout(bootstrapTimer.current);
      bootstrapTimer.current = null;
      active.current = false;
      run.current?.("window.T3DeviceStream?.stop();");
      handlers.current.onInputConnected(false);
    };
  }, []);

  const [source] = useState(() => ({
    html: deviceStreamDocument(
      configuration,
      deviceStreamScript,
      resolve(msg("Device viewer stopped unexpectedly.")),
    ),
    baseURL: baseUrl,
  }));

  const command = (button: keyof DeviceStreamRef) => {
    run.current?.(`window.T3DeviceStream?.command(${JSON.stringify(button)});`);
  };

  useImperativeHandle(ref, () => ({
    home: () => command("home"),
    back: () => command("back"),
    appSwitcher: () => command("appSwitcher"),
    rotate: () => command("rotate"),
  }));

  const answer = (id: number, value: string | null) => {
    run.current?.(`window.T3DeviceStream?.answer(${id}, ${JSON.stringify(value)});`);
  };

  const processTerminated = () => {
    if (!active.current || failed.current) return;
    handlers.current.onInputConnected(false);
    if (!onRecoverProcess()) {
      fail(resolve(msg("Device viewer stopped. Reconnect to try again.")));
    }
  };

  return (
    <View layout={{ flex: 1 }} style={{ background }}>
      <WebView
        source={source}
        allowedURLs={["about:blank", baseUrl]}
        layout={{ flex: 1 }}
        nested
        scrollEnabled={false}
        mediaPlaybackRequiresUserAction={false}
        onAttach={(_post, runScript) => {
          run.current = runScript;
          return () => {
            if (run.current === runScript) run.current = null;
          };
        }}
        onLoadError={() =>
          fail(resolve(msg("Device viewer could not load. Reconnect to try again.")))
        }
        onTerminate={processTerminated}
        onMessage={(data) => {
          if (!active.current || failed.current) return;
          const message = deviceStreamMessage(data);
          if (message?.type === "unauthorized") handlers.current.onUnauthorized();
          else if (message?.type === "input") handlers.current.onInputConnected(message.connected);
          else if (message?.type === "retry") onRetry();
          else if (message?.type === "clipboard") {
            const { id } = message;
            void t3Platform()
              .pastedText()
              .then(
                (text) => answer(id, text ?? null),
                () => answer(id, null),
              );
          } else if (message?.type === "hostPaste") {
            const { id } = message;
            void handlers.current.pasteText(message.text).then(
              (delivery) => answer(id, delivery),
              () => answer(id, null),
            );
          } else if (message?.type === "status") {
            clearBootstrapTimer();
            if (message.status === "error") {
              fail(
                message.detail === undefined
                  ? m(msg("Device stream failed."))
                  : streamDetailText(message.detail, m),
              );
            } else {
              setStatus(message.status);
              if (message.status === "streaming") handlers.current.onStreaming();
            }
          }
        }}
      />
      {status !== "streaming" ? (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            gap: 16,
            paddingLeft: 24,
            paddingRight: 24,
          }}
          style={{ background }}
        >
          {status === "connecting" ? <ActivityIndicator /> : null}
          <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
            {status === "error" ? (error ?? "") : resolve(msg("Connecting to device..."))}
          </Text>
          {status === "error" ? (
            <Button label={resolve(msg("Reconnect"))} tone="secondary" onPress={onRetry} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
