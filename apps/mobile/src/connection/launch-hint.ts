import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";

import * as NativeWebSocket from "../native/nativeWebSocket";
import { launchHintJson } from "../native/nativeWebSocketLaunchHint";

interface ValidatedHeaderSocket {
  readonly prepared: PreparedConnection;
  readonly socketUrl: string;
}

const validatedSockets = new Map<EnvironmentId, ValidatedHeaderSocket>();
let activeHintEnvironmentId: EnvironmentId | null = null;
let lastWrittenHintJson: string | null = null;

function writeHintForValidated(validated: ValidatedHeaderSocket): void {
  const hint = launchHintJson(validated.prepared, validated.socketUrl);
  if (hint === null) {
    NativeWebSocket.forgetLaunchHint(validated.prepared.environmentId);
    if (activeHintEnvironmentId === validated.prepared.environmentId) {
      lastWrittenHintJson = null;
    }
    return;
  }
  if (hint === lastWrittenHintJson) return;
  lastWrittenHintJson = hint;
  NativeWebSocket.setLaunchHint(hint);
}

/**
 * Records a validated header-authorized socket and persists the native `T3EarlySocket` launch
 * hint when the endpoint is TLS or loopback.
 */
export function recordValidatedHeaderSocket(input: ValidatedHeaderSocket): void {
  const probeHint = launchHintJson(input.prepared, input.socketUrl);
  if (probeHint === null) {
    const existingTlsHint = validatedSockets.get(input.prepared.environmentId);
    if (existingTlsHint !== undefined) {
      // A temporary plain-HTTP fallback must not write an insecure hint or wipe a validated TLS hint.
      activeHintEnvironmentId = input.prepared.environmentId;
      writeHintForValidated(existingTlsHint);
      return;
    }
    NativeWebSocket.forgetLaunchHint(input.prepared.environmentId);
    if (activeHintEnvironmentId === input.prepared.environmentId) {
      activeHintEnvironmentId = null;
      lastWrittenHintJson = null;
    }
    return;
  }
  validatedSockets.set(input.prepared.environmentId, input);
  activeHintEnvironmentId = input.prepared.environmentId;
  writeHintForValidated(input);
}

/** Clears cached state and forgets any persisted native launch hint for an environment. */
export function forgetEnvironmentLaunchHint(environmentId: EnvironmentId): void {
  validatedSockets.delete(environmentId);
  if (activeHintEnvironmentId === environmentId) {
    activeHintEnvironmentId = null;
    lastWrittenHintJson = null;
  }
  NativeWebSocket.forgetLaunchHint(environmentId);
}

/** Immediately invalidates any cached or persisted relay-backed early-socket launch hints on sign-out. */
export function forgetRelayLaunchHints(): void {
  for (const [environmentId, validated] of validatedSockets) {
    const auth = validated.prepared.httpAuthorization;
    if (auth?._tag === "Dpop" && auth.directConnection === undefined) {
      validatedSockets.delete(environmentId);
      if (activeHintEnvironmentId === environmentId) {
        activeHintEnvironmentId = null;
        lastWrittenHintJson = null;
      }
      NativeWebSocket.forgetLaunchHint(environmentId);
    }
  }
  NativeWebSocket.forgetRelayLaunchHint();
}

/** Resets module state between isolated unit tests. */
export function resetLaunchHintStateForTests(): void {
  validatedSockets.clear();
  activeHintEnvironmentId = null;
  lastWrittenHintJson = null;
}
