import { runsAvailability } from "@t3tools/client-runtime/runs/presentation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { PluginCardError, type PluginLiveState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isPluginCardError = Schema.is(PluginCardError);

/** @public */
export const DROP_REASON_MAX_CHARS = 500;

export function dropReasonInput(raw: string): {
  readonly reason: string | null;
  readonly tooLong: boolean;
} {
  const reason = raw.trim();
  if (reason === "") return { reason: null, tooLong: false };
  if (reason.length > DROP_REASON_MAX_CHARS) return { reason: null, tooLong: true };
  return { reason, tooLong: false };
}

export type DropOutcome =
  | { readonly kind: "dropped"; readonly pairOpen: boolean }
  | { readonly kind: "already-closed" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "unknown" };

export function dropOutcome(
  result: AtomCommandResult<{ readonly pairOpen: boolean }, unknown>,
): DropOutcome {
  if (result._tag === "Success") return { kind: "dropped", pairOpen: result.value.pairOpen };
  if (isAtomCommandInterrupted(result)) return { kind: "unknown" };
  const error = squashAtomCommandFailure(result);
  if (!isPluginCardError(error)) return { kind: "unknown" };
  if (error.reason === "initiative-closed") return { kind: "already-closed" };
  return { kind: "failed", message: error.message };
}

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;
const shellQuote = (value: string) =>
  SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** dp lets only a person at a terminal abandon an unfinished pair, so RuCode can't run this itself. */
export function abandonPairCommand(slug: string, reason: string): string {
  return `dp pair close ${shellQuote(slug)} --abandon --reason=${shellQuote(reason)}`;
}

/** @public */
export type InitiativeDropAvailability =
  | { readonly kind: "hidden" }
  | { readonly kind: "enabled" }
  | {
      readonly kind: "disabled";
      readonly reason:
        | "dp-missing"
        | "dp-incompatible"
        | "dp-failed"
        | "permission-loading"
        | "no-permission";
    };

/**
 * @public
 * Dropping needs dispatch, not a signed-in Claude, so no Claude provider is passed to
 * `runsAvailability`.
 */
export function initiativeDropAvailability(
  live: PluginLiveState | null,
  permission: boolean | null,
): InitiativeDropAvailability {
  if (live === null) return { kind: "hidden" };
  const availability = runsAvailability(live, null);
  if (availability.kind === "unsupported") return { kind: "hidden" };
  if (availability.kind === "unavailable") {
    if (availability.reason === "claude-signed-out") return { kind: "hidden" };
    return { kind: "disabled", reason: availability.reason };
  }
  if (permission === null) return { kind: "disabled", reason: "permission-loading" };
  if (!permission) return { kind: "disabled", reason: "no-permission" };
  return { kind: "enabled" };
}
