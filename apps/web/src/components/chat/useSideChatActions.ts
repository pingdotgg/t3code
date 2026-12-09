import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useState } from "react";

import { useThreadActions } from "../../hooks/useThreadActions";
import { useEnvironmentScope } from "../../state/session";
import { readThreadShell } from "../../state/entities";
import { useRightPanelStore } from "../../rightPanelStore";
import { toastManager } from "../ui/toast";

type SideChatAction = "promote-side-chat" | "settle-side-chat" | "unsettle-side-chat";

export type SideChatActions = ReturnType<typeof useSideChatActions>;

export function useSideChatActions(
  parentRef: ScopedThreadRef | null,
  onPromote: ((threadId: ThreadId) => void) | undefined,
) {
  const canOperate = useEnvironmentScope(
    parentRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const { settleThread, unsettleThread } = useThreadActions();
  const [changingSettlement, setChangingSettlement] = useState(false);

  const items = (shell: EnvironmentThreadShell | null): ContextMenuItem<SideChatAction>[] => {
    if (!shell) return [];
    const settled = shell.settledOverride === "settled";
    return [
      ...(onPromote
        ? [
            {
              id: "promote-side-chat" as const,
              label: "Promote to thread",
              disabled: changingSettlement,
            },
          ]
        : []),
      {
        id: settled ? "unsettle-side-chat" : "settle-side-chat",
        label: settled ? "Un-settle" : "Settle",
        disabled: !canOperate || changingSettlement || threadRuntimeIsActive(shell.runtime),
      },
    ];
  };

  const run = async (action: SideChatAction, threadId: ThreadId) => {
    if (!parentRef || !canOperate || changingSettlement) return;
    if (action === "promote-side-chat") {
      onPromote?.(threadId);
      return;
    }
    const ref = scopeThreadRef(parentRef.environmentId, threadId);
    const shell = readThreadShell(ref);
    if (!shell || threadRuntimeIsActive(shell.runtime)) return;
    setChangingSettlement(true);
    const result = await (action === "settle-side-chat" ? settleThread(ref) : unsettleThread(ref));
    setChangingSettlement(false);
    if (result._tag === "Success") {
      if (action === "settle-side-chat") {
        useRightPanelStore.getState().closeSurface(parentRef, `thread:${threadId}`);
      }
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title:
          action === "settle-side-chat"
            ? "Could not settle the side chat"
            : "Could not un-settle the side chat",
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return { items, run };
}
