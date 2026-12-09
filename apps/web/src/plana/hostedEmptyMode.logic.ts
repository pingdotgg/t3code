import { isManualPairingAllowed } from "@t3tools/shared/planaConfig";

export type HostedEmptyMode =
  | "local-off"
  | "plana-unconfigured"
  | "plana-hosted"
  | "t3-connect"
  | "manual-pairing";

export interface HostedEmptyModeInput {
  readonly cloudEnabled: boolean;
  readonly localEnvironmentOff: boolean;
  readonly manualPairingAllowed: boolean;
}

export function resolveHostedEmptyMode(input: HostedEmptyModeInput): HostedEmptyMode {
  if (input.localEnvironmentOff) return "local-off";
  if (!input.manualPairingAllowed) {
    return input.cloudEnabled ? "plana-hosted" : "plana-unconfigured";
  }
  return input.cloudEnabled ? "t3-connect" : "manual-pairing";
}

export function resolveCurrentHostedEmptyMode(input: {
  readonly cloudEnabled: boolean;
  readonly localEnvironmentOff: boolean;
}): HostedEmptyMode {
  return resolveHostedEmptyMode({
    ...input,
    manualPairingAllowed: isManualPairingAllowed(),
  });
}
