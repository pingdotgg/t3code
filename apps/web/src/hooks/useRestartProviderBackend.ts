import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { ensureLocalApi } from "../localApi";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { toastManager } from "../components/ui/toast";

export function useRestartProviderBackend(environmentId: EnvironmentId | null) {
  const allowed = useAtomValue(serverEnvironment.restartProvider.permissionAtom(environmentId));
  const restart = useAtomCommand(serverEnvironment.restartProvider);
  return {
    allowed,
    run: async (instanceId: ProviderInstanceId) => {
      if (environmentId === null || !allowed) return;
      if (
        !(await ensureLocalApi().dialogs.confirm(
          "Restart this provider backend? All chats using this provider account on this environment will pause and resume automatically. This reloads MCP tools. Thread history is kept.",
          { variant: "destructive" },
        ))
      )
        return;
      const result = await restart({ environmentId, input: { instanceId } });
      if (result._tag === "Success")
        toastManager.add({
          type: "success",
          title: "Provider backend restarted",
          description: "Interrupted chats will resume automatically.",
        });
    },
  };
}
