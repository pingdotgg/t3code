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

export function runAttachCommand(
  attachCommand: string,
  entry: ConnectionCatalogEntry,
): { readonly command: string; readonly runsOnThisMachine: boolean } {
  if (
    entry.target._tag === "PrimaryConnectionTarget" ||
    isDesktopLocalConnectionTarget(entry.target)
  ) {
    return { command: attachCommand, runsOnThisMachine: true };
  }
  if (Option.isSome(entry.profile) && entry.profile.value._tag === "SshConnectionProfile") {
    return {
      command: `ssh -t ${entry.profile.value.target.alias} ${shellQuote(attachCommand)}`,
      runsOnThisMachine: true,
    };
  }
  return { command: attachCommand, runsOnThisMachine: false };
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
    readonly steering: boolean;
  },
): ReadonlyArray<{ readonly id: RunMenuAction; readonly disabled: boolean }> {
  // A closing pair is already on its way out, so it takes no second close or a take-over.
  const live = run.state !== "closed" && run.state !== "closing" && !status.stale;
  const { driver, supervisor } = run.roles;
  return [
    { id: "open-driver-terminal", disabled: driver.attachCommand === null },
    { id: "open-supervisor-terminal", disabled: supervisor.attachCommand === null },
    { id: "close-pair", disabled: !live || !availability.steering },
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
