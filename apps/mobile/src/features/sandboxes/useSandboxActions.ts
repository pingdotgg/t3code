import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type SandboxActionResult, type SandboxEntry } from "@t3tools/contracts/sandbox";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironments } from "../../state/environments";
import { sandboxDisplayName } from "../../state/preferences";
import {
  findLiveSandboxWorkspace,
  findSandboxEnvironmentId,
  forgetRemovedSandbox,
  controlPlaneSignedInAtom,
  openSandbox,
  sandboxHostCommands,
  sandboxOperationAtom,
  type PreparedSandboxWorkspace,
} from "../../state/sandbox";
import { isControlPlaneSandboxHost } from "../../state/sandbox-host";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useSandboxPreferences } from "./useSandboxHost";

/** Which saved environment reaches each sandbox, and whether it is connected right now. */
export function useSandboxConnections() {
  const entries = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const { presentationById } = useEnvironments();
  const { sandboxEnvironments } = useSandboxPreferences();
  return (sandbox: Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId">) => {
    const environmentId = findSandboxEnvironmentId({ sandbox, entries, sandboxEnvironments });
    return {
      environmentId,
      connected:
        environmentId !== null &&
        presentationById.get(environmentId)?.connection.phase === "connected",
    };
  };
}

/** Whether this device may run sandbox commands on a host: signed in, in direct mode. */
export function useCanOperateSandboxHost(hostEnvironmentId: EnvironmentId | null): boolean {
  const direct = isControlPlaneSandboxHost(hostEnvironmentId);
  const scoped = useEnvironmentScope(
    direct ? null : hostEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const signedIn = useAtomValue(controlPlaneSignedInAtom);
  return direct ? signedIn : scoped;
}

/**
 * What a person can do to a sandbox from a list row or its page, through the host's server, or
 * the control plane itself in direct mode.
 */
export function useSandboxActions(hostEnvironmentId: EnvironmentId | null) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const canOperate = useCanOperateSandboxHost(hostEnvironmentId);
  const busy = useAtomValue(sandboxOperationAtom)?.phase === "running";
  const sleepSandbox = useAtomCommand(sandboxHostCommands.sleep, {
    label: "sandbox sleep",
    reportFailure: false,
  });
  const removeSandbox = useAtomCommand(sandboxHostCommands.remove, {
    label: "sandbox remove",
    reportFailure: false,
  });

  /** Reports a failed request, or one the host answered as not done. True when it worked. */
  const succeeded = (title: string, result: AtomCommandResult<SandboxActionResult, unknown>) => {
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(title, String(squashAtomCommandFailure(result)));
      }
      return false;
    }
    if (!result.value.ok) Dialog.alert(title, result.value.message);
    return result.value.ok;
  };

  const openDraft = (workspace: PreparedSandboxWorkspace) =>
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          requestId: uuidv4(),
          environmentId: String(workspace.environmentId),
          projectId: String(workspace.project.id),
        },
      },
    });

  return {
    canOperate,
    busy,
    openDraft,
    /** Opens a new thread in the sandbox, waking and connecting it first when needed. */
    open: async (sandbox: SandboxEntry) => {
      if (hostEnvironmentId === null) return;
      const workspace =
        findLiveSandboxWorkspace(sandbox) ??
        (await openSandbox({
          hostEnvironmentId,
          rpcInput: { mode: "existing", name: sandbox.name, profile: sandbox.profile },
        }));
      if (workspace) openDraft(workspace);
    },
    sleep: async (sandbox: SandboxEntry) => {
      if (hostEnvironmentId === null) return;
      succeeded(
        gt`Could not put ${{ sandbox: sandboxDisplayName(sandbox.name) }} to sleep`,
        await sleepSandbox({
          environmentId: hostEnvironmentId,
          input: {
            name: sandbox.name,
            ...(sandbox.profile ? { profile: sandbox.profile } : {}),
          },
        }),
      );
    },
    /** Asks first, then removes the sandbox and its saved connection. */
    remove: (sandbox: SandboxEntry, onRemoved?: () => void) => {
      if (hostEnvironmentId === null) return;
      Dialog.alert(
        gt`Remove ${{ sandbox: sandboxDisplayName(sandbox.name) }}?`,
        gt`This deletes the sandbox and any work in it that has not been pushed.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          {
            text: gt`Remove`,
            style: "destructive",
            onPress: () => {
              void (async () => {
                const removed = succeeded(
                  gt`Could not remove ${{ sandbox: sandboxDisplayName(sandbox.name) }}`,
                  await removeSandbox({
                    environmentId: hostEnvironmentId,
                    input: {
                      name: sandbox.name,
                      ...(sandbox.profile ? { profile: sandbox.profile } : {}),
                      force: true,
                    },
                  }),
                );
                if (!removed) return;
                await forgetRemovedSandbox(sandbox);
                onRemoved?.();
              })();
            },
          },
        ],
      );
    },
    copySshCommand: (sandbox: SandboxEntry) => {
      if (sandbox.sshHost) void tryCopyTextWithHaptic(`ssh ${sandbox.sshHost}`);
    },
  };
}
