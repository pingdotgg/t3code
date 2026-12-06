import {
  bootServiceStartsUnattended,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type RefereeStatus,
} from "@t3tools/contracts";

import type { BootServiceView } from "../../settings/bootService/bootServiceState.logic";

export interface PickerMachineInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly kind: EnvironmentMachineKind;
  readonly os: "darwin" | "linux" | "windows" | "unknown";
  readonly isCurrent: boolean;
  readonly connected: boolean;
  readonly account: string | null;
  readonly sshHost: string | null;
  readonly boot: BootServiceView;
  readonly referee: RefereeStatus | null;
  readonly pairs:
    | "ready"
    | "dp-missing"
    | "dp-incompatible"
    | "operator-unbound"
    | "unreadable"
    | "unsupported"
    | "loading";
  /** Whether this connection may unpack, start and authorize a pair there. */
  readonly canRunPairs: boolean;
  readonly moveReason: string | null;
  readonly projectSelectionRequired: boolean;
}

export type PickerBootFact =
  | "starts-at-boot"
  | "starts-at-login"
  | "stops-when-mac-sleeps"
  | "no-boot-start"
  | "no-login-start"
  | null;

export type PickerDisabled =
  | {
      readonly kind:
        | "not-connected"
        | "dispatch-missing"
        | "dispatch-incompatible"
        | "server-too-old"
        | "operator-unbound"
        | "unreadable"
        | "no-permission"
        | "pick-project-there";
    }
  | { readonly kind: "move-unavailable"; readonly reason: string }
  | { readonly kind: "pack-failed"; readonly message: string };

export interface PickerRow {
  readonly input: PickerMachineInput;
  readonly bootFact: PickerBootFact;
  readonly startsUnattended: boolean;
  readonly disabled: PickerDisabled | null;
}

function startsUnattended(input: PickerMachineInput): boolean {
  return (
    input.os !== "darwin" &&
    input.boot.kind === "ready" &&
    bootServiceStartsUnattended(input.boot.status)
  );
}

function bootFact(input: PickerMachineInput): PickerBootFact {
  if (input.os === "darwin") return "stops-when-mac-sleeps";
  if (input.boot.kind !== "ready") return null;
  const { status } = input.boot;
  const login = "startsAt" in status && status.startsAt === "login";
  if (bootServiceStartsUnattended(status)) return login ? "starts-at-login" : "starts-at-boot";
  return login ? "no-login-start" : "no-boot-start";
}

function disabledReason(
  input: PickerMachineInput,
  packFailure: string | null,
): PickerDisabled | null {
  if (!input.connected) return { kind: "not-connected" };
  switch (input.pairs) {
    case "unsupported":
      return { kind: "server-too-old" };
    case "dp-missing":
      return { kind: "dispatch-missing" };
    case "dp-incompatible":
      return { kind: "dispatch-incompatible" };
    default:
      break;
  }
  if (input.isCurrent) return null;
  if (input.pairs === "operator-unbound") return { kind: "operator-unbound" };
  if (input.pairs === "unreadable") return { kind: "unreadable" };
  if (!input.canRunPairs) return { kind: "no-permission" };
  if (packFailure !== null) return { kind: "pack-failed", message: packFailure };
  if (input.projectSelectionRequired) return { kind: "pick-project-there" };
  if (input.moveReason !== null) return { kind: "move-unavailable", reason: input.moveReason };
  return null;
}

export function machinePickerRows(
  inputs: ReadonlyArray<PickerMachineInput>,
  packFailure: string | null,
): ReadonlyArray<PickerRow> {
  return inputs.map((input) => ({
    input,
    bootFact: bootFact(input),
    startsUnattended: startsUnattended(input),
    disabled: disabledReason(input, packFailure),
  }));
}

/** A Mac never reads as unattended, so a chat on one defaults to a machine that is. */
export function defaultPickerMachine(rows: ReadonlyArray<PickerRow>): EnvironmentId | null {
  const current = rows.find((row) => row.input.isCurrent);
  if (current && current.disabled === null && current.startsUnattended) {
    return current.input.environmentId;
  }
  const unattended = rows.find((row) => row.disabled === null && row.startsUnattended);
  if (unattended) return unattended.input.environmentId;
  if (current) return current.input.environmentId;
  return rows.find((row) => row.disabled === null)?.input.environmentId ?? null;
}

export function isOtherAccountMove(
  current: PickerMachineInput,
  target: PickerMachineInput,
): boolean {
  return (
    current.sshHost !== null &&
    current.sshHost === target.sshHost &&
    current.account !== null &&
    target.account !== null &&
    current.account !== target.account
  );
}
