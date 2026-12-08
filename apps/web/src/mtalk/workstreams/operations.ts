import { useStableCallback } from "../../hooks/useStableCallback";
import { useAtomCommand } from "../../state/use-atom-command";
import { commands, useWorkstreamState } from "./state";
import { randomUUID } from "../../lib/utils";
import { CommandId, type WorkstreamThread } from "@t3tools/contracts";
import { moveWorkstreamThreads } from "./operations.logic";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { orchestrationEnvironment } from "../../state/orchestration";
import { readThreadShell } from "../../state/entities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { getClientSettings } from "../../hooks/useSettings";
export function useWorkstreamMoves() {
  const dispatch = useStableCallback(
    useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand, {
      reportFailure: false,
    }),
  );
  const forget = useStableCallback(useAtomCommand(commands.forget, { reportFailure: false }));
  return useStableCallback(
    async (
      threads: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">[],
      name: string | null | undefined,
      automatic: boolean = false,
    ) => {
      const organizer = useWorkstreamState.getState().organizer;
      return moveWorkstreamThreads(threads, name, automatic, {
        enabled: () => getClientSettings().workstreamsEnabled,
        tags: (t) =>
          readThreadShell(scopeThreadRef(t.environmentId, t.threadId))?.source.tags ?? t.tags,
        tag: (t, change) =>
          dispatch({
            environmentId: t.environmentId,
            input: {
              type: "thread.tag.set",
              commandId: CommandId.make(randomUUID()),
              threadId: t.threadId,
              tag: change.tag,
              tagged: change.enabled,
            },
          }),
        forget: async (succeeded) => {
          if (!automatic && organizer) {
            const cleared = await forget({
              environmentId: organizer,
              input: {
                threads: succeeded.map((t) => ({
                  environmentId: t.environmentId,
                  threadId: t.threadId,
                })),
              },
            });
            if (cleared._tag === "Success")
              useWorkstreamState.setState((s) => {
                const clear = (status: typeof s.status) =>
                  status
                    ? {
                        ...status,
                        placements: status.placements.filter(
                          (p) =>
                            !succeeded.some(
                              (t) =>
                                t.environmentId === p.environmentId && t.threadId === p.threadId,
                            ),
                        ),
                      }
                    : null;
                const machineStatuses = new Map(s.machineStatuses);
                const prior = machineStatuses.get(organizer);
                if (prior) machineStatuses.set(organizer, clear(prior)!);
                return {
                  status: clear(s.status),
                  organizerStatus: clear(s.organizerStatus),
                  machineStatuses,
                };
              });
          }
        },
      });
    },
  );
}
