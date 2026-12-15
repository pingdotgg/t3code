import { mSource, msg } from "gt-react-native";

import type { StatusTone } from "../../components/StatusPill";
import type { MessageResolver } from "../../i18n/messages";
import type { RemoteClientConnectionState } from "../../lib/connection";

export function connectionTone(
  state: RemoteClientConnectionState,
  awaitingApproval?: boolean,
  resolve: MessageResolver = mSource,
): StatusTone {
  if (state === "reconnecting" && awaitingApproval) {
    return {
      label: resolve(msg("Waiting for approval")),
      pillClassName: "bg-update",
      textClassName: "text-update-foreground",
    };
  }
  switch (state) {
    case "connected":
      return {
        label: resolve(msg({ context: "connection status" })`Connected`),
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "reconnecting":
      return {
        label: resolve(msg({ context: "connection status" })`Reconnecting`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "waking":
      return {
        label: resolve(msg({ context: "connection status" })`Waking up`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "connecting":
      return {
        label: resolve(msg({ context: "connection status" })`Connecting`),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "unsupported":
      return {
        label: resolve(msg("Client not supported")),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
    case "error":
      return {
        label: resolve(msg("Connection failed")),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "offline":
      return {
        label: resolve(msg({ context: "connection status" })`Offline`),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "available":
      return {
        label: resolve(msg({ context: "connection status" })`Available`),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}
