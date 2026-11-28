import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";

import type { Theme } from "../../ui/theme.ts";

type Phase = EnvironmentPresentation["connection"]["phase"];

export const phaseLabel: Record<Phase, string> = {
  available: "Available",
  offline: "Offline",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  connected: "Connected",
  error: "Error",
  unsupported: "Unsupported",
};

export function phaseColor(theme: Theme, phase: Phase): string {
  switch (phase) {
    case "connected":
      return theme.online;
    case "connecting":
    case "reconnecting":
      return theme.working;
    case "error":
    case "offline":
      return theme.danger;
    case "available":
    case "unsupported":
      return theme.secondary;
  }
}
