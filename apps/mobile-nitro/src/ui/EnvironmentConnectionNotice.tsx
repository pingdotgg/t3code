import {
  connectionErrorText,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import { Text, View } from "react-nitro-renderer";

import { copyText } from "../platform/native.ts";
import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";

export type ConnectionNoticeResource = "preview" | "review" | "terminal";

function noticeTitle(
  phase: EnvironmentConnectionPhase,
  environment: string,
  awaitingApproval: boolean,
): string {
  if (awaitingApproval) return `Waiting for ${environment} to approve this device`;
  switch (phase) {
    case "offline":
      return "You are offline";
    case "connecting":
      return `Connecting to ${environment}...`;
    case "reconnecting":
      return `Reconnecting to ${environment}...`;
    case "unsupported":
      return "Client not supported";
    case "error":
      return `${environment} is unavailable`;
    case "available":
      return `${environment} is disconnected`;
    case "connected":
      return "";
  }
}

function noticeDetail(
  phase: EnvironmentConnectionPhase,
  resource: ConnectionNoticeResource,
  error: string | null,
  awaitingApproval: boolean,
): string {
  if (error !== null && awaitingApproval) return error;
  if (error !== null) {
    return phase === "reconnecting" ? `The app will keep retrying automatically. ${error}` : error;
  }
  switch (phase) {
    case "offline":
      return `Cached data remains available. The ${resource} will load when your connection returns.`;
    case "connecting":
    case "reconnecting":
      return `The ${resource} will load as soon as the environment is ready.`;
    case "unsupported":
      return "Use compatible versions of the app and server to connect.";
    case "available":
    case "error":
      return `Reconnect the environment to load the ${resource}.`;
    case "connected":
      return "";
  }
}

/**
 * apps/mobile's EnvironmentConnectionNotice: fills its parent, centered, in place of a resource
 * (preview, review, terminal) its environment can't load yet, with "Retry now" except while
 * offline or unsupported. Tapping the trace ID copies it.
 */
export function EnvironmentConnectionNotice(props: {
  readonly environmentLabel: string;
  readonly connection: EnvironmentConnectionPresentation;
  readonly resource: ConnectionNoticeResource;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const { connection } = props;
  const awaitingApproval = connection.awaitingApproval === true;
  const retrying = connection.phase === "connecting" || connection.phase === "reconnecting";
  const traceId = connection.traceId;
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: 32,
        paddingRight: 32,
      }}
    >
      <View layout={{ maxWidth: 320, alignItems: "center", gap: 12 }}>
        <Icon
          name={
            retrying
              ? "arrow.triangle.2.circlepath"
              : connection.phase === "offline"
                ? "wifi.slash"
                : "bolt.horizontal.circle"
          }
          size={24}
          color={theme.iconMuted}
        />
        <Text fontSize={18} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {noticeTitle(connection.phase, props.environmentLabel, awaitingApproval)}
        </Text>
        <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={0}>
          {noticeDetail(
            connection.phase,
            props.resource,
            connectionErrorText(connection),
            awaitingApproval,
          )}
        </Text>
        {traceId === null ? null : (
          <Pressable onPress={() => copyText(traceId)}>
            <Text fontSize={13} color={theme.secondary}>
              {`Trace ID: ${traceId}`}
            </Text>
          </Pressable>
        )}
        {connection.phase !== "offline" && connection.phase !== "unsupported" ? (
          <Pressable
            onPress={props.onRetry}
            layout={{
              marginTop: 4,
              minHeight: 40,
              paddingLeft: 16,
              paddingRight: 16,
              justifyContent: "center",
            }}
            style={{ background: theme.subtle, cornerRadius: 14 }}
          >
            <Text fontSize={15} fontWeight="semibold" color={theme.foreground}>
              Retry now
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
