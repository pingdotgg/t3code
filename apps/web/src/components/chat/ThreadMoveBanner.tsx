import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { T, useGT } from "gt-react";
import { AlertCircleIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cancelThreadMove, dismissThreadMoveError, retryThreadMove } from "../../state/threadMove";
import type { ThreadMoveState } from "../../state/threadMove.logic";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const THREAD_MOVE_BANNER_ID = "thread-move";

export function useThreadMoveBannerItem(
  threadRef: ScopedThreadRef | null,
  moveState: ThreadMoveState,
  onOpenThread?: (threadRef: ScopedThreadRef) => void,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  const [showLogs, setShowLogs] = useState(false);

  if (threadRef === null || moveState.phase === "idle") {
    return null;
  }

  const logToggleAction =
    moveState.logs.length > 0 ? (
      <Button size="xs" variant="ghost" onClick={() => setShowLogs((current) => !current)}>
        {showLogs ? <T>Hide logs</T> : <T>Show logs</T>}
      </Button>
    ) : null;

  const logBody =
    moveState.logs.length > 0 && showLogs ? (
      <ComposerBanner.Body>
        <ComposerBanner.Scroll>
          <pre className="whitespace-pre-wrap break-all font-mono text-2xs/4 text-muted-foreground">
            {moveState.logs.join("\n")}
          </pre>
        </ComposerBanner.Scroll>
      </ComposerBanner.Body>
    ) : undefined;

  if (moveState.phase === "error") {
    return {
      id: THREAD_MOVE_BANNER_ID,
      variant: "error",
      group: "environment",
      icon: <AlertCircleIcon className="size-3.5 text-error" />,
      title: moveState.targetLabel
        ? gt`Could not move thread to ${{ target: moveState.targetLabel }}`
        : gt`Could not move thread`,
      description: moveState.errorMessage ?? gt`An error occurred while moving this thread.`,
      ...(logBody ? { children: logBody } : {}),
      actions: (
        <>
          {logToggleAction}
          {moveState.retryInput ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => void retryThreadMove(threadRef, onOpenThread)}
            >
              <T>Retry</T>
            </Button>
          ) : null}
        </>
      ),
      dismissLabel: gt`Dismiss`,
      onDismiss: () => dismissThreadMoveError(threadRef),
    };
  }

  return {
    id: THREAD_MOVE_BANNER_ID,
    variant: "info",
    group: "environment",
    icon: <Spinner size="xs" aria-hidden="true" />,
    title:
      moveState.stageDetail ??
      (moveState.targetLabel
        ? gt`Moving thread to ${{ target: moveState.targetLabel }}…`
        : gt`Moving thread…`),
    ...(moveState.sandboxName
      ? {
          description: gt`Sandbox: ${{ name: displaySandboxName(moveState.sandboxName, sandboxNameScript) }}`,
        }
      : {}),
    ...(logBody ? { children: logBody } : {}),
    actions: (
      <>
        {logToggleAction}
        {moveState.canCancel ? (
          <Button size="xs" variant="ghost" onClick={() => cancelThreadMove(threadRef)}>
            <T>Cancel</T>
          </Button>
        ) : null}
      </>
    ),
  };
}
