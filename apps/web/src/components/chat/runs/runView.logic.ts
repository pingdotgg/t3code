import type {
  ConnectionCatalogEntry,
  EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import {
  runAttentionItems,
  type RunAttentionItem,
  type RunConnection,
  type RunSpendView,
  type RunStatus,
} from "@t3tools/client-runtime/runs/presentation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  CliSessionError,
  PluginCardError,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
  type PluginRunRole,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";

export function toRunConnection(
  connection: EnvironmentConnectionPresentation,
  lastSeenAt: string | null,
): RunConnection {
  switch (connection.phase) {
    case "connected":
      return { kind: "connected" };
    case "connecting":
    case "reconnecting":
      return { kind: "reconnecting" };
    default:
      return { kind: "offline", lastSeenAt };
  }
}

const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

export function commandForEnvironment(
  command: string,
  entry: ConnectionCatalogEntry,
): { readonly command: string; readonly runsOnThisMachine: boolean } {
  if (
    entry.target._tag === "PrimaryConnectionTarget" ||
    isDesktopLocalConnectionTarget(entry.target)
  ) {
    return { command, runsOnThisMachine: true };
  }
  if (Option.isSome(entry.profile) && entry.profile.value._tag === "SshConnectionProfile") {
    // Mirrors buildSshHostSpec and baseSshArgs in packages/ssh, which is Node-only and not importable from web.
    const { alias, hostname, username, port } = entry.profile.value.target;
    const destination = alias.trim() || hostname.trim();
    if (destination.length === 0) return { command, runsOnThisMachine: false };
    const host = username ? `${username}@${destination}` : destination;
    const portArg = port === null ? "" : `-p ${port} `;
    return {
      command: `ssh -t ${portArg}${host} ${shellQuote(command)}`,
      runsOnThisMachine: true,
    };
  }
  return { command, runsOnThisMachine: false };
}

export type RunMenuAction =
  | "open-driver-terminal"
  | "open-supervisor-terminal"
  | "close-pair"
  | "take-over-driver"
  | "take-over-supervisor";

export function runMenuEntries(
  run: PluginRun,
  status: RunStatus,
  availability: {
    readonly takeOver: Readonly<Record<PluginRunRole, boolean>>;
    readonly closePair: boolean;
  },
): ReadonlyArray<{ readonly id: RunMenuAction; readonly disabled: boolean }> {
  const live = run.state !== "closed" && run.state !== "closing" && !status.stale;
  const { driver, supervisor } = run.roles;
  return [
    { id: "open-driver-terminal", disabled: driver.attachCommand === null },
    { id: "open-supervisor-terminal", disabled: supervisor.attachCommand === null },
    // Closing again finishes a close stuck waiting on an idle supervisor.
    {
      id: "close-pair",
      disabled: run.state === "closed" || status.stale || !availability.closePair,
    },
    { id: "take-over-driver", disabled: !live || !availability.takeOver.driver },
    { id: "take-over-supervisor", disabled: !live || !availability.takeOver.supervisor },
  ];
}

export type RunStatusCardLine =
  | { readonly kind: "status" }
  | RunAttentionItem
  | {
      readonly kind: "check-in";
      readonly at: string;
      readonly text: string;
      readonly note: "rate-limited" | "offline" | "reconnecting" | null;
    }
  | { readonly kind: "history" };

export function statusCardLines(
  run: PluginRun,
  live: PluginLiveState,
  status: RunStatus,
): ReadonlyArray<RunStatusCardLine> {
  const lines: RunStatusCardLine[] = [{ kind: "status" }, ...runAttentionItems(run, live)];
  if (run.lastCheckIn !== null) {
    lines.push({
      kind: "check-in",
      at: run.lastCheckIn.at,
      text: run.lastCheckIn.text,
      note:
        status.kind === "rate-limited" ||
        status.kind === "offline" ||
        status.kind === "reconnecting"
          ? status.kind
          : null,
    });
  }
  lines.push({ kind: "history" });
  return lines;
}

export type RunBudget =
  | { readonly kind: "unknown" }
  | {
      readonly kind: "spent";
      readonly usd: number;
      readonly ceilingUsd: number | null;
      readonly approximate: boolean;
      readonly nearCeiling: boolean;
    };

export function runBudget(spend: RunSpendView): RunBudget {
  if (spend.usd === null) return { kind: "unknown" };
  return {
    kind: "spent",
    usd: spend.usd,
    ceilingUsd: spend.ceilingUsd,
    approximate: spend.approximate,
    nearCeiling: spend.nearCeiling,
  };
}

export function currentRoleThread(
  run: PluginRun,
  role: PluginRunRole,
  threadId: ThreadId,
): ThreadId | null {
  const current = run.roles[role].threadId;
  return current === null || current === threadId ? null : current;
}

const isServerRefusal = Schema.is(Schema.Union([PluginCardError, CliSessionError]));

/**
 * A refusal means the server answered and did nothing. Anything else (a dropped socket, an
 * interrupt, a defect) may have reached the server, so its outcome is unknown.
 */
export function runCommandOutcome(
  result: AtomCommandResult<unknown, unknown>,
):
  | { readonly kind: "done" }
  | { readonly kind: "refused"; readonly error: PluginCardError | CliSessionError }
  | { readonly kind: "unknown" } {
  if (result._tag === "Success") return { kind: "done" };
  if (isAtomCommandInterrupted(result)) return { kind: "unknown" };
  const error = squashAtomCommandFailure(result);
  return isServerRefusal(error) ? { kind: "refused", error } : { kind: "unknown" };
}

type ClosePairOutcome =
  | { readonly kind: "closed" | "closing" }
  | { readonly kind: "incomplete"; readonly detail: string | null }
  | { readonly kind: "dispatch-too-old" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "unknown" };

export function closePairOutcome(
  result: AtomCommandResult<{ readonly state: "closing" | "closed" }, unknown>,
): ClosePairOutcome {
  if (result._tag === "Success") return { kind: result.value.state };
  const outcome = runCommandOutcome(result);
  if (outcome.kind !== "refused") return { kind: "unknown" };
  const { error } = outcome;
  if (error._tag === "PluginCardError") {
    if (error.reason === "pair-incomplete")
      return { kind: "incomplete", detail: error.detail ?? null };
    // A dispatch older than the operator close can still close from a person's terminal.
    if (error.reason === "dp-incompatible") return { kind: "dispatch-too-old" };
  }
  return { kind: "failed", message: error.message };
}

/** Waves before the current one are merged; the current one counts once all its parts settle. */
export function wavesMerged(wave: PluginLiveInitiative["wave"]): {
  readonly settled: number;
  readonly total: number;
} | null {
  if (wave.total <= 0) return null;
  const currentDone = wave.partsTotal > 0 && wave.partsSettled >= wave.partsTotal;
  const settled = Math.min(wave.total, Math.max(0, currentDone ? wave.current : wave.current - 1));
  return { settled, total: wave.total };
}
