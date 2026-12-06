import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { canBackgroundCommandItem } from "@t3tools/client-runtime/state/thread-execution";
import {
  OrchestrationV2BackgroundCommandError,
  type EnvironmentId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, T } from "gt-react";
import { useState, type KeyboardEvent, type MouseEvent } from "react";
import { m } from "~/i18n/messages";

import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentThreadDetails } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";

const isBackgroundCommandError = Schema.is(OrchestrationV2BackgroundCommandError);

function stopRowToggle(event: KeyboardEvent<HTMLElement>) {
  if (event.key === "Enter" || event.key === " ") {
    event.stopPropagation();
  }
}

export function BackgroundCommandButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly separated?: boolean;
}) {
  const supported =
    useServerConfigs().get(props.environmentId)?.environment.capabilities.commandBackgrounding ===
    true;
  const permitted = useAtomValue(
    orchestrationEnvironment.backgroundCommand.permissionAtom(props.environmentId),
  );
  const eligible = useAtomValue(
    environmentThreadDetails.threadAtom(scopeThreadRef(props.environmentId, props.threadId)),
    (thread) => canBackgroundCommandItem(thread?.projection, props.itemId),
  );
  const backgroundCommand = useAtomCommand(orchestrationEnvironment.backgroundCommand);
  const [busy, setBusy] = useState(false);

  if (!supported || !permitted || !eligible) return null;

  const handleClick = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (busy) return;
    setBusy(true);
    const result = await backgroundCommand({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      if (isBackgroundCommandError(error) && error.reason === "not-running") return;
      toastManager.add({
        type: "error",
        title: m(msg("Could not move command to background")),
        description: thrownErrorMessage(error, m) ?? undefined,
      });
    }
  };

  return (
    <span className="background-command-reveal flex shrink-0 items-center gap-1.5 text-sm">
      {props.separated ? (
        <span aria-hidden className="text-muted-foreground">
          ·
        </span>
      ) : null}
      <InlineButton
        disabled={busy}
        onClick={(event) => void handleClick(event)}
        onKeyDown={stopRowToggle}
      >
        {busy ? <T>Backgrounding...</T> : <T>Run in background</T>}
      </InlineButton>
    </span>
  );
}
