import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T } from "gt-react";
import { AudioLinesIcon } from "lucide-react";

import { tandemBoard } from "../../state/desktopControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "./ReadOnlyComposerBar";

/** Stands in for the composer on a bubble: the live session writes to it, not the user. */
export function TandemBubbleBar({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const canWrite = useAtomValue(tandemBoard.promote.permissionAtom(environmentId));
  const promote = useAtomCommand(tandemBoard.promote);
  return (
    <ReadOnlyComposerBar
      actions={
        <Button
          size="sm"
          variant="ghost"
          disabled={!canWrite}
          onClick={() => void promote({ environmentId, input: { threadId } })}
        >
          <T>Keep as a thread</T>
        </Button>
      }
    >
      <ReadOnlyComposerLead>
        <AudioLinesIcon className="size-4 shrink-0" />
        <span className="min-w-0 truncate font-medium text-foreground">
          <T>Tandem live session</T>
        </span>
      </ReadOnlyComposerLead>
      <ReadOnlyComposerStatus>
        <T>Keep it as a thread to reply here</T>
      </ReadOnlyComposerStatus>
    </ReadOnlyComposerBar>
  );
}
