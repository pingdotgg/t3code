import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  continuityReasonDescription,
  continuityReasonLabel,
} from "@t3tools/client-runtime/state/thread-continuity";
import type { ContinuitySnapshotResult, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { mSource, T, useGT, useMessages } from "gt-react";
import { ActivityIcon } from "lucide-react";
import { useState } from "react";

import { controlPlaneEnvironment } from "../../state/controlPlane";
import { useAtomCommand } from "../../state/use-atom-command";
import { ContinuityContractDialog } from "../continuity/ContinuityContractDialog";
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const EMPTY_CONTINUITY_ATOM = Atom.make<
  AsyncResult.AsyncResult<ContinuitySnapshotResult | null, unknown>
>(AsyncResult.success(null));

function failureText(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error ? (thrownErrorMessage(err, mSource) ?? err.message) : String(err);
}

/**
 * Single-thread continuity banner controller. Draft threads pass `threadId: null` so zero RPCs run.
 */
export function useContinuityBanner(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly threadTitle: string;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const [dialogOpen, setDialogOpen] = useState(false);

  const snapshotAtom =
    input.threadId === null
      ? EMPTY_CONTINUITY_ATOM
      : controlPlaneEnvironment.continuitySnapshot({
          environmentId: input.environmentId,
          input: { threadId: input.threadId, includeClosed: true },
        });
  const snapshotResult = useAtomValue(snapshotAtom);
  const refreshSnapshot = useAtomRefresh(snapshotAtom);
  const canOperate = useAtomValue(
    controlPlaneEnvironment.continuityContractUpsert.permissionAtom(input.environmentId),
  );
  const revokeContract = useAtomCommand(controlPlaneEnvironment.continuityContractRevoke);

  const item =
    input.threadId !== null && AsyncResult.isSuccess(snapshotResult)
      ? (snapshotResult.value?.items.find((entry) => entry.threadId === input.threadId) ?? null)
      : null;

  const show =
    item !== null &&
    (item.contract?.status === "active" ||
      item.primaryReason === "eligible_for_resume" ||
      item.primaryReason === "shared_or_unisolated_checkout" ||
      item.primaryReason === "repeat_loop_detected" ||
      item.primaryReason === "attempt_limit_reached" ||
      item.primaryReason === "base_changed" ||
      (item.primaryReason === "manual_stop" && item.contract !== null));

  const handleRevoke = async () => {
    if (input.threadId === null) return;
    const result = await revokeContract({
      environmentId: input.environmentId,
      input: { threadId: input.threadId, status: "revoked" },
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Contract revoked`,
        description: gt`Existing files and diffs were left untouched.`,
      });
      refreshSnapshot();
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not revoke contract`,
        description: failureText(result),
      });
    }
  };

  const bannerItem: ComposerBannerStackItem | null =
    show && item !== null && input.threadId !== null
      ? {
          id: `continuity:${item.threadId}`,
          variant: item.destination === "needs_you" ? "warning" : "default",
          group: "attention",
          icon: <ActivityIcon />,
          title: m(continuityReasonLabel(item.primaryReason)),
          description: m(continuityReasonDescription(item.primaryReason)),
          actions: (
            <div className="flex flex-wrap items-center gap-1.5">
              <InlineButton
                onClick={() =>
                  void navigate({
                    to: "/continuity",
                    search: {
                      env: input.environmentId,
                      thread: item.threadId,
                    },
                  })
                }
              >
                <T>Open continuity</T>
              </InlineButton>
              <Button
                size="compact"
                variant="outline"
                disabled={!canOperate}
                onClick={() => setDialogOpen(true)}
              >
                {item.contract === null ? <T>Define completion</T> : <T>Edit contract</T>}
              </Button>
              {item.contract?.status === "active" ? (
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={!canOperate}
                  onClick={() => void handleRevoke()}
                >
                  <T>Revoke</T>
                </Button>
              ) : null}
            </div>
          ),
        }
      : null;

  const contractDialog =
    dialogOpen && input.threadId !== null ? (
      <ContinuityContractDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        environmentId={input.environmentId}
        threadId={input.threadId}
        threadTitle={input.threadTitle}
        initialContract={item?.contract ?? null}
        onSaved={refreshSnapshot}
      />
    ) : null;

  return { bannerItem, contractDialog };
}
