import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { MessageSquareShareIcon } from "lucide-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { linearAgentEnvironment, useLinearMirrorTargets } from "~/state/linearAgent";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Mirrors a thread to one of its linked Linear issues and reports the outcome in a toast. */
export function useMirrorThreadToLinear() {
  const mirrorThread = useAtomCommand(linearAgentEnvironment.mirrorThread, {
    reportFailure: false,
  });
  return async (threadRef: ScopedThreadRef, identifier: string) => {
    const result = await mirrorThread({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, issueIdentifier: identifier },
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: m(msg`Mirrored to ${{ identifier }}`),
        description: result.value.alreadyMirrored
          ? m(msg("This thread already has a session on the issue."))
          : m(msg("The history is on its way to Linear.")),
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not mirror to Linear")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };
}

/** Beside a linked Linear issue: mirrors the thread to it while it has no live session there. */
export function LinearMirrorButton({
  threadRef,
  identifier,
}: {
  threadRef: ScopedThreadRef;
  identifier: string;
}) {
  const gt = useGT();
  const targets = useLinearMirrorTargets(threadRef);
  const mirror = useMirrorThreadToLinear();
  const [pending, setPending] = useState(false);
  const key = identifier.trim().toLowerCase();
  const target = targets.find((candidate) => candidate.identifier.toLowerCase() === key);
  if (target === undefined) return null;
  const label = gt`Mirror to Linear`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={label}
          disabled={pending}
          onClick={async () => {
            setPending(true);
            await mirror(threadRef, target.identifier);
            setPending(false);
          }}
        />
      }
      label={label}
    >
      <MessageSquareShareIcon aria-hidden className="size-3.5" />
    </SharedTooltipTrigger>
  );
}
