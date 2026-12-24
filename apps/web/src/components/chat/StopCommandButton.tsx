import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { SquareIcon } from "lucide-react";
import { use, useState, type KeyboardEvent } from "react";
import { useEnvironmentProviders } from "../../state/environments";
import { useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { TimelineRowActivityCtx } from "./timelineRowContext";

// Only these adapters implement `stopCommand`; the rest stay hidden rather than fail on click.
const COMMAND_STOP_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

/** Whether the thread's provider can stop one command, so callers only offer or mention Stop when it exists. */
export function useThreadSupportsCommandStop(threadRef: ScopedThreadRef | null): boolean {
  const shell = useThreadShell(threadRef);
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    threadRef === null ? undefined : providersByEnvironment.get(threadRef.environmentId);
  const driver = providers?.find((entry) => entry.instanceId === shell?.providerInstanceId)?.driver;
  return driver !== undefined && COMMAND_STOP_DRIVERS.has(driver);
}

export function StopCommandButton({
  threadRef,
  item,
  onKeyDown,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly item: OrchestrationV2TurnItem;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  const gt = useGT();
  const { isWorking, latestRunId } = use(TimelineRowActivityCtx);
  const sameThread = threadRef !== null && item.threadId === threadRef.threadId;
  const supportsCommandStop = useThreadSupportsCommandStop(sameThread ? threadRef : null);
  const canOperate = useAtomValue(
    orchestrationEnvironment.stopCommand.permissionAtom(threadRef?.environmentId ?? null),
  );
  const stopCommand = useAtomCommand(orchestrationEnvironment.stopCommand);
  const [stopping, setStopping] = useState(false);

  if (
    threadRef === null ||
    !sameThread ||
    item.type !== "command_execution" ||
    item.status !== "running" ||
    !isWorking ||
    item.runId === null ||
    item.runId !== latestRunId ||
    !supportsCommandStop ||
    !canOperate
  ) {
    return null;
  }

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    const result = await stopCommand({
      environmentId: threadRef.environmentId,
      input: { threadId: item.threadId, itemId: item.id },
    });
    setStopping(false);
    if (result._tag === "Failure") {
      const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
      const notReady =
        error?._tag === "OrchestrationV2StopCommandError" && error.reason === "not-ready";
      toastManager.add({
        type: notReady ? "warning" : "error",
        title: notReady
          ? gt`The command is still starting. Try again in a moment.`
          : gt`Could not stop the command`,
      });
    }
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-micro"
          variant="ghost-destructive"
          aria-label={gt`Stop command`}
          disabled={stopping}
          onClick={(event) => {
            event.stopPropagation();
            void stop();
          }}
          onKeyDown={onKeyDown}
        />
      }
      label={gt`Stop this command. The agent keeps going.`}
    >
      {stopping ? (
        <Spinner aria-hidden size="xs" />
      ) : (
        <SquareIcon aria-hidden className="size-3 fill-current" />
      )}
    </SharedTooltipTrigger>
  );
}
