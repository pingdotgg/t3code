import { RegistryContext } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { BootServiceStatus, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type ReactNode, useContext, useEffect, useState } from "react";

import { m } from "~/i18n/messages";
import { readThreadShells } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { BootServiceConfirmDialog } from "./BootServiceConfirmDialog";
import {
  bootServiceStatusQuery,
  setBootServiceEnabled,
  useBootServiceStatus,
} from "./bootServiceState";
import {
  bootServiceCommandOutcomeUnknown,
  bootServiceTurnOnRestarts,
} from "./bootServiceState.logic";

interface PendingConfirm {
  readonly agentNames: ReadonlyArray<string>;
  readonly answer: (confirmed: boolean) => void;
}

/**
 * Opens the confirm when turning on restarts the server, then runs the command; resolves to the
 * resulting status or null when cancelled. The caller renders `confirmDialog`.
 */
export function useTurnOnBootService(environmentId: EnvironmentId): {
  /** `onStart` runs once the turn-on is going ahead, so never after a cancelled confirm. */
  readonly turnOn: (onStart?: () => void) => Promise<BootServiceStatus | null>;
  readonly turnOff: () => Promise<BootServiceStatus | null>;
  readonly busy: boolean;
  /** The switch position asked for, held until the status read after the command lands. */
  readonly requested: boolean | null;
  readonly confirmDialog: ReactNode;
} {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const environment = useEnvironment(environmentId);
  const { view, isPending } = useBootServiceStatus(environmentId);
  const setEnabled = useAtomCommand(setBootServiceEnabled);
  const [running, setRunning] = useState(false);
  const [requested, setRequested] = useState<boolean | null>(null);
  // Kept after the dialog closes, so its text holds still while it animates out.
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  if (requested !== null && !running && !isPending) setRequested(null);
  const machine = environment?.label ?? "";

  const disconnected = view.kind === "unknown" && view.reason === "disconnected";
  // The confirm names the agents working when it opened, so it must not outlive the connection.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pending turn-on when the machine's connection drops
  useEffect(() => {
    if (disconnected) confirm?.answer(false);
  }, [disconnected, confirm]);

  const run = async (enabled: boolean): Promise<BootServiceStatus | null> => {
    setRunning(true);
    setRequested(enabled);
    const result = await setEnabled({ environmentId, input: { enabled } });
    setRunning(false);
    if (result._tag === "Success") return result.value;
    setRequested(null);
    const error = squashAtomCommandFailure(result);
    if (isAtomCommandInterrupted(result) || bootServiceCommandOutcomeUnknown(error)) {
      registry.refresh(bootServiceStatusQuery({ environmentId, input: {} }));
      return null;
    }
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: enabled
          ? gt("Couldn't turn on the service on {machine}", { machine })
          : gt("Couldn't turn off the service on {machine}", { machine }),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt("An error occurred."),
      }),
    );
    return null;
  };

  const turnOn = async (onStart?: () => void) => {
    if (bootServiceTurnOnRestarts(view)) {
      const agentNames = readThreadShells()
        .filter((thread) => thread.environmentId === environmentId && isThreadWorking(thread))
        .map((thread) => thread.title);
      const confirmed = await new Promise<boolean>((answer) => {
        setConfirm({ agentNames, answer });
        setConfirmOpen(true);
      });
      setConfirmOpen(false);
      if (!confirmed) return null;
    }
    onStart?.();
    return run(true);
  };

  return {
    turnOn,
    turnOff: () => run(false),
    busy: running || requested !== null,
    requested,
    confirmDialog: (
      <BootServiceConfirmDialog
        open={confirmOpen}
        machineLabel={machine}
        startsAt={
          view.kind === "ready" && "startsAt" in view.status ? view.status.startsAt : "boot"
        }
        agentNames={confirm?.agentNames ?? []}
        onAnswer={(confirmed) => confirm?.answer(confirmed)}
      />
    ),
  };
}
