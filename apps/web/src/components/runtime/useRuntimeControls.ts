import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProjectId, ScopedProjectRef } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { NO_ENVIRONMENT } from "./useProjectRuntime";

/** Asks first, as a destructive action, and resolves false when the user declines. */
export async function confirmRuntimeAction(text: string, destructive: boolean): Promise<boolean> {
  const confirmed = await settlePromise(() =>
    ensureLocalApi().dialogs.confirm(text, destructive ? { variant: "destructive" } : undefined),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

/** Start and Stop for a project's runtime, gated by the caller's permission on the environment. */
export function useRuntimeControls(projectRef: ScopedProjectRef | null) {
  const environmentId = projectRef?.environmentId ?? NO_ENVIRONMENT;
  const startRuntime = useAtomCommand(runtimePanelEnvironment.startRuntime);
  const stopRuntime = useAtomCommand(runtimePanelEnvironment.stopRuntime);
  const canStart = useAtomValue(runtimePanelEnvironment.startRuntime.permissionAtom(environmentId));
  const canStop = useAtomValue(runtimePanelEnvironment.stopRuntime.permissionAtom(environmentId));
  const [pending, setPending] = useState<"start" | "stop" | null>(null);

  const run = async (kind: "start" | "stop", projectId: ProjectId) => {
    setPending(kind);
    const result = await (kind === "start" ? startRuntime : stopRuntime)({
      environmentId,
      input: { projectId },
    });
    setPending(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: m(
        kind === "start" ? msg("Could not start the runtime") : msg("Could not stop the runtime"),
      ),
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };

  return {
    pending,
    canStart: canStart && projectRef !== null && pending === null,
    canStop: canStop && projectRef !== null && pending === null,
    start: () => {
      if (projectRef !== null) return run("start", projectRef.projectId);
    },
    /** Confirms first; the caller passes the runtime's display name for the prompt. */
    stop: async (displayName: string) => {
      if (projectRef === null) return;
      const confirmed = await confirmRuntimeAction(
        m(msg`Stop ${{ name: displayName }}? Sessions running in it will end.`),
        true,
      );
      if (confirmed) await run("stop", projectRef.projectId);
    },
  };
}
