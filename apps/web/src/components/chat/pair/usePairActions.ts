import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { DispatchPairRpcError, type DispatchPair, type EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";

import { readLocalApi } from "~/localApi";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../../ui/toast";
import { usePairActionText } from "./pairCopy";
import { dispatchPairAtoms } from "./pairState";
import type { PairAction } from "./pairView.logic";

const isServerRefusal = Schema.is(DispatchPairRpcError);

const STOP_REASON = "Stopped from RuCode";

export function usePairActionLabel(): (action: PairAction) => string {
  return usePairActionText();
}

/**
 * Reports a pair command that did not succeed and says whether it did. A refusal shows dp's own
 * message; anything else (a dropped socket, an interrupt) may still have reached dp, so the card
 * waits for the next snapshot instead of guessing.
 */
export function useReportPairCommand(): (result: AtomCommandResult<unknown, unknown>) => boolean {
  const gt = useGT();
  return (result) => {
    if (result._tag === "Success") return true;
    const error = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
    if (isServerRefusal(error)) {
      toastManager.add({
        type: "error",
        title: gt("Dispatch couldn't do that"),
        description: error.message,
      });
      return false;
    }
    toastManager.add({
      type: "info",
      title: gt("RuCode couldn't confirm that."),
      description: gt("The card updates when dispatch reports it."),
    });
    return false;
  };
}

/** Rounded to whole dollars, the precision the card shows spend in. */
export function formatUsd(usd: number): string {
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

export function usePairActions(
  environmentId: EnvironmentId | null,
  pair: DispatchPair | null,
): {
  readonly run: (action: PairAction) => Promise<void>;
  readonly busy: PairAction | null;
  readonly allowed: (action: PairAction) => boolean;
} {
  const gt = useGT();
  const label = usePairActionText();
  const report = useReportPairCommand();
  const options = { reportFailure: false };
  const setSupervision = useAtomCommand(dispatchPairAtoms.setSupervision, options);
  const checkIn = useAtomCommand(dispatchPairAtoms.checkIn, options);
  const stop = useAtomCommand(dispatchPairAtoms.stop, options);
  const settle = useAtomCommand(dispatchPairAtoms.settle, options);
  const permitted = {
    supervision:
      useAtomValue(dispatchPairAtoms.setSupervision.permissionAtom(environmentId)) === true,
    checkIn: useAtomValue(dispatchPairAtoms.checkIn.permissionAtom(environmentId)) === true,
    stop: useAtomValue(dispatchPairAtoms.stop.permissionAtom(environmentId)) === true,
    settle: useAtomValue(dispatchPairAtoms.settle.permissionAtom(environmentId)) === true,
  };
  const [busy, setBusy] = useState<PairAction | null>(null);

  const allowed = (action: PairAction) => {
    switch (action) {
      case "pause-supervision":
      case "resume-supervision":
        return permitted.supervision;
      case "check-in":
        return permitted.checkIn;
      case "stop":
        return permitted.stop;
      case "settle":
        return permitted.settle;
    }
  };

  const confirmStop = async (target: DispatchPair) => {
    const api = readLocalApi();
    if (!api) return false;
    const { partsMerged, partsTotal, partsRunning } = target.progress;
    const notStarted = Math.max(0, partsTotal - partsMerged - partsRunning);
    const message = [
      gt("Stop the {slug} pair?", { slug: target.initiative }),
      [
        gt("The driver stops now; parts that are running keep their branches."),
        gt(
          "{merged, plural, one {{merged} merged part stays merged} other {{merged} merged parts stay merged}} and {notStarted, plural, one {{notStarted} part won't start} other {{notStarted} parts won't start}}.",
          { merged: partsMerged, notStarted },
        ),
        gt("The supervisor stops checking in."),
        gt("{total} of the {ceiling} ceiling is spent so far.", {
          total: formatUsd(target.spend.totalUsd),
          ceiling: formatUsd(target.spend.ceilingUsd),
        }),
      ].join(" "),
    ].join("\n");
    const answer = await settlePromise(() =>
      api.dialogs.confirm(message, { variant: "destructive", confirmLabel: label("stop") }),
    );
    return answer._tag === "Success" && answer.value;
  };

  const execute = (action: PairAction, environmentId: EnvironmentId, target: DispatchPair) => {
    const slug = target.initiative;
    switch (action) {
      case "pause-supervision":
      case "resume-supervision":
        return setSupervision({
          environmentId,
          input: { slug, paused: action === "pause-supervision" },
        });
      case "check-in":
        return checkIn({ environmentId, input: { slug } });
      case "stop":
        // dp closes only completed work; anything with an unmerged part stops with --abandon.
        return stop({
          environmentId,
          input: {
            slug,
            reason: STOP_REASON,
            abandon: target.progress.partsMerged < target.progress.partsTotal,
          },
        });
      case "settle":
        return settle({ environmentId, input: { slug } });
    }
  };

  const run = async (action: PairAction) => {
    if (environmentId === null || pair === null || busy !== null || !allowed(action)) return;
    if (action === "stop" && !(await confirmStop(pair))) return;
    setBusy(action);
    const result = await execute(action, environmentId, pair);
    setBusy(null);
    report(result);
  };

  return { run, busy, allowed };
}
