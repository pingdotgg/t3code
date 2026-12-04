import {
  orchestrationProtocolCompatibilityError,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { LinkedMachineStatus } from "@t3tools/client-runtime/live-agents";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export interface AvailableCloudEnvironmentPresentation {
  readonly connectionError: string | null;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly statusText: string;
}

/** An unsaved machine, from what it last reported about itself. */
export function availableCloudEnvironmentPresentation(
  status: LinkedMachineStatus | null,
  resolve: MessageResolver = m,
): AvailableCloudEnvironmentPresentation {
  const compatibilityError = status?.descriptor
    ? orchestrationProtocolCompatibilityError(status.descriptor)
    : null;
  if (compatibilityError !== null) {
    const message = errorDisplayMessage(compatibilityError, resolve) ?? compatibilityError.message;
    return {
      connectionError: message,
      connectionState: "unsupported",
      statusText: message,
    };
  }
  if (status?.online) {
    return {
      connectionError: null,
      connectionState: "available",
      statusText: resolve(msg`Available · ${{ product: "T3 Connect" }} online`),
    };
  }
  const offline = resolve(msg("This machine is offline."));
  return {
    connectionError: offline,
    connectionState: "error",
    statusText: offline,
  };
}
