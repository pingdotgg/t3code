import {
  connectionErrorText,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { hostKeyProblem, reviewHostKey } from "../features/settings/hostKey.ts";
import { type MessageResolver, useMessages } from "../i18n/messages.ts";
import { copyText } from "../platform/native.ts";
import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useSafeArea } from "./safeArea.ts";
import { useTheme } from "./theme.ts";

export type ConnectionNoticeResource = "preview" | "review" | "terminal";

function noticeTitle(
  phase: EnvironmentConnectionPhase,
  environment: string,
  awaitingApproval: boolean,
  resolve: MessageResolver,
): string {
  if (awaitingApproval) return resolve(msg`Waiting for ${{ environment }} to approve this device`);
  switch (phase) {
    case "offline":
      return resolve(msg("You are offline"));
    case "connecting":
      return resolve(msg`Connecting to ${{ environment }}...`);
    case "reconnecting":
      return resolve(msg`Reconnecting to ${{ environment }}...`);
    case "unsupported":
      return resolve(msg("Client not supported"));
    case "error":
      return resolve(msg`${{ environment }} is unavailable`);
    case "available":
      return resolve(msg`${{ environment }} is disconnected`);
    case "connected":
      return "";
  }
}

const OFFLINE_DETAIL = {
  preview: msg(
    "Cached data remains available. The preview will load when your connection returns.",
  ),
  review: msg("Cached data remains available. The review will load when your connection returns."),
  terminal: msg(
    "Cached data remains available. The terminal will load when your connection returns.",
  ),
} satisfies Record<ConnectionNoticeResource, string>;

const CONNECTING_DETAIL = {
  preview: msg("The preview will load as soon as the environment is ready."),
  review: msg("The review will load as soon as the environment is ready."),
  terminal: msg("The terminal will load as soon as the environment is ready."),
} satisfies Record<ConnectionNoticeResource, string>;

const RECONNECT_DETAIL = {
  preview: msg("Reconnect the environment to load the preview."),
  review: msg("Reconnect the environment to load the review."),
  terminal: msg("Reconnect the environment to load the terminal."),
} satisfies Record<ConnectionNoticeResource, string>;

function noticeDetail(
  phase: EnvironmentConnectionPhase,
  resource: ConnectionNoticeResource,
  error: string | null,
  awaitingApproval: boolean,
  resolve: MessageResolver,
): string {
  if (error !== null && awaitingApproval) return error;
  if (error !== null) {
    return phase === "reconnecting"
      ? resolve(msg`The app will keep retrying automatically. ${{ error }}`)
      : error;
  }
  switch (phase) {
    case "offline":
      return resolve(OFFLINE_DETAIL[resource]);
    case "connecting":
    case "reconnecting":
      return resolve(CONNECTING_DETAIL[resource]);
    case "unsupported":
      return resolve(msg("Use compatible versions of the app and server to connect."));
    case "available":
    case "error":
      return resolve(RECONNECT_DETAIL[resource]);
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
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connection: EnvironmentConnectionPresentation;
  readonly resource: ConnectionNoticeResource;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const { connection } = props;
  const awaitingApproval = connection.awaitingApproval === true;
  const retrying = connection.phase === "connecting" || connection.phase === "reconnecting";
  const traceId = connection.traceId;
  const offeredHostKey = connection.offeredHostKey;
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: insets.left + 32,
        paddingRight: insets.right + 32,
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
        <Text
          fontSize={18}
          fontWeight="bold"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {hostKeyProblem(connection, props.environmentLabel, m) ??
            noticeTitle(connection.phase, props.environmentLabel, awaitingApproval, m)}
        </Text>
        <Text
          fontSize={14}
          lineHeight={20}
          color={theme.secondary}
          textAlign="center"
          numberOfLines={0}
        >
          {noticeDetail(
            connection.phase,
            props.resource,
            connectionErrorText(connection, m),
            awaitingApproval,
            m,
          )}
        </Text>
        {traceId === null ? null : (
          <Pressable onPress={() => copyText(traceId)}>
            <Text fontSize={13} color={theme.secondary}>
              {`${m(msg("Trace ID:"))} ${traceId}`}
            </Text>
          </Pressable>
        )}
        {connection.phase !== "offline" && connection.phase !== "unsupported" ? (
          <Pressable
            onPress={
              offeredHostKey === undefined
                ? props.onRetry
                : () =>
                    void reviewHostKey(props.environmentId, props.environmentLabel, offeredHostKey)
            }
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
              {offeredHostKey === undefined ? m(msg("Retry now")) : m(msg("Trust new identity"))}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
