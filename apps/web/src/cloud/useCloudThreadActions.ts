import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isOfflineThreadLifecycleDispatchResult,
  setThreadLifecycleOverlay,
  threadLifecycleOverlayAtom,
} from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentProvisionDisposeResult,
  EnvironmentProvisionPauseResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { forgetProvisionedSandbox, provisionedSandboxFor } from "./provisionedSandboxLeases";

type DisposeOutcome = { readonly kind: "absent" } | EnvironmentProvisionDisposeResult;
type PauseOutcome = { readonly kind: "absent" } | EnvironmentProvisionPauseResult;

/**
 * A thread's cloud machine through the thread's own actions: archive pauses it, delete releases
 * it, and the thread menu can stop it. A delete on a machine that is offline only hides the thread
 * here and replays when the machine reconnects.
 */
export function useCloudThreadActions() {
  const m = useMessages();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const disposeProvisionedEnvironment = useAtomCommand(
    serverEnvironment.disposeProvisionedEnvironment,
    { reportFailure: false },
  );
  const pauseProvisionedEnvironment = useAtomCommand(
    serverEnvironment.pauseProvisionedEnvironment,
    { reportFailure: false },
  );

  const disposeBox = async (target: ScopedThreadRef) => {
    const lease = provisionedSandboxFor(target);
    if (!lease) return AsyncResult.success<DisposeOutcome>({ kind: "absent" });
    const result = await disposeProvisionedEnvironment({
      environmentId: lease.managerEnvironmentId,
      input: { leaseId: lease.leaseId, sandboxId: lease.sandboxId },
    });
    if (result._tag === "Success" && result.value.kind === "disposed") {
      forgetProvisionedSandbox(target);
    }
    return result;
  };

  /** Pauses an archived thread's cloud machine, which then stops billing for compute. */
  const pauseBox = async (target: ScopedThreadRef) => {
    const lease = provisionedSandboxFor(target);
    if (!lease) return AsyncResult.success<PauseOutcome>({ kind: "absent" });
    const result = await pauseProvisionedEnvironment({
      environmentId: lease.managerEnvironmentId,
      input: { leaseId: lease.leaseId, sandboxId: lease.sandboxId },
    });
    if (result._tag === "Success" && result.value.kind === "refused") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Cloud workspace remains running")),
          description: result.value.message,
        }),
      );
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Could not pause cloud workspace")),
          description: m(msg("Retry when the cloud manager is reachable.")),
        }),
      );
    }
    return result;
  };

  const releaseBoxAfterDelete = async (target: ScopedThreadRef) => {
    const result = await disposeBox(target);
    if (result._tag === "Success") {
      const value = result.value;
      if (value.kind === "absent" || value.kind === "disposed") return;
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Thread deleted, but its cloud machine is still running.")),
          description: value.message,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Thread deleted, but its cloud machine is still running.")),
          description: m(msg("Retry deleting the thread after the cloud manager is reachable.")),
        }),
      );
    }
  };

  /**
   * What a thread delete reads before it runs: whether the thread's machine is connected, and
   * the step to take once the delete dispatch returns.
   */
  const beginDelete = (target: ScopedThreadRef) => {
    const connection = appAtomRegistry.get(
      environmentPresentations.presentationAtom(target.environmentId),
    )?.connection;
    const workspaceMissing = connection?.blockedReason === "workspace-missing";
    const pendingOverlay = appAtomRegistry.get(threadLifecycleOverlayAtom).get(threadKey(target));
    return {
      connected: connection?.phase === "connected",
      /**
       * After a delete dispatch succeeds: an offline delete only hides the thread here, with
       * Undo, and a machine that is gone for good can release its lease now. Any other delete
       * releases the thread's cloud machine.
       */
      afterDelete: async (dispatched: unknown, threadRef: ScopedThreadRef) => {
        if (!isOfflineThreadLifecycleDispatchResult(dispatched)) {
          await releaseBoxAfterDelete(threadRef);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: m(msg("Deleted on this device")),
            description: m(msg("It will be removed from the machine if it reconnects.")),
            actionProps: {
              children: m(msg("Undo")),
              onClick: () => setThreadLifecycleOverlay(appAtomRegistry, target, pendingOverlay),
            },
          }),
        );
        if (workspaceMissing) await releaseBoxAfterDelete(target);
      },
    };
  };

  /** An unsettle wakes the thread's machine first, unless it only undoes a settle made here. */
  const wakeForUnsettle = async (target: ScopedThreadRef) => {
    const pendingLocalSettle =
      appAtomRegistry.get(threadLifecycleOverlayAtom).get(threadKey(target))?.kind === "settled";
    if (!pendingLocalSettle) await retryEnvironment(target.environmentId);
  };

  const stopProvisionedCloudMachine = async (target: ScopedThreadRef) => {
    const lease = provisionedSandboxFor(target);
    if (!lease) return;
    const api = readLocalApi();
    if (!api) return;
    const thread = readThreadShell(target);
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(
        [
          m(
            msg`Stop the cloud machine for "${{
              title:
                thread?.title ??
                m(msg({ context: "fallback name inside a confirmation question" })`this thread`),
            }}"?`,
          ),
          m(msg("This permanently stops the cloud machine and ends any running work.")),
          m(msg("The thread and conversation will remain.")),
        ].join("\n"),
        { variant: "destructive" },
      ),
    );
    if (confirmed._tag === "Failure") {
      const error = squashAtomCommandFailure(confirmed);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not confirm cloud machine stop")),
          description: error instanceof Error ? error.message : m(msg("An error occurred.")),
        }),
      );
      return;
    }
    if (!confirmed.value) return;

    const result = await disposeBox(target);
    if (result._tag === "Success" && result.value.kind === "absent") return;
    if (result._tag === "Success" && result.value.kind === "disposed") {
      toastManager.add({
        type: "success",
        title: m(msg("Cloud machine stopped")),
        description: m(msg("The thread remains, but its cloud workspace has been released.")),
      });
      return;
    }
    const description =
      result._tag === "Success" && result.value.kind === "refused"
        ? result.value.message
        : m(msg("Retry after the cloud manager is reachable."));
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Could not stop cloud machine")),
        description,
      }),
    );
  };

  return { pauseBox, beginDelete, wakeForUnsettle, stopProvisionedCloudMachine };
}
