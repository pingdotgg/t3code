import { squashAtomCommandFailure } from "@t2code/client-runtime/state/runtime";
import { spaceDriveErrorMessage } from "@t2code/client-runtime/state/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceDriveConflict, SpacePageId } from "@t2code/contracts/spaces";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";

function Version({ title, text }: { title: string; text: string | null }) {
  return (
    <div className="min-w-0 rounded-md border p-3">
      <h4 className="mb-1 text-xs font-medium text-muted-foreground">{title}</h4>
      {text === null ? (
        <p className="text-sm text-muted-foreground italic">
          <T>Deleted</T>
        </p>
      ) : text === "" ? (
        <p className="text-sm text-muted-foreground italic">
          <T>No text, such as an image</T>
        </p>
      ) : (
        <p dir="auto" className="max-h-40 overflow-y-auto text-sm break-words whitespace-pre-wrap">
          {text}
        </p>
      )}
    </div>
  );
}

export function SpaceDriveSyncConflicts({
  environmentId,
  pageId,
  canResolve,
  waitsFor,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly canResolve: boolean;
  /** What has to happen before a choice reaches the page or the Doc, while sync is stopped. */
  readonly waitsFor: "resume" | "reconnect" | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    spacesEnvironment.drive.conflicts({ environmentId, input: { environmentId, pageId } }),
  );
  const resolve = useAtomCommand(spacesEnvironment.drive.resolveConflict, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keep = async (conflict: SpaceDriveConflict, side: "spaces" | "google") => {
    setBusy(conflict.conflictId);
    setError(null);
    const result = await resolve({
      environmentId,
      input: { environmentId, pageId, conflictId: conflict.conflictId, keep: side },
    });
    setBusy(null);
    if (result._tag === "Failure")
      setError(spaceDriveErrorMessage(squashAtomCommandFailure(result), m));
  };
  const conflicts = query.data?.conflicts;
  const failure = error ?? (query.failure ? spaceDriveErrorMessage(query.failure, m) : null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Resolve conflicts</T>
          </DialogTitle>
          <DialogDescription>
            {waitsFor === "resume" ? (
              <T>
                These parts changed on both sides. Choose which version to keep. Syncing is paused,
                so your choice applies after you resume.
              </T>
            ) : waitsFor === "reconnect" ? (
              <T>
                These parts changed on both sides. Choose which version to keep. Syncing is stopped,
                so your choice applies after you reconnect.
              </T>
            ) : (
              <T>
                These parts changed on both sides. Choose which version to keep. The rest of the
                page keeps syncing.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {failure ? (
            <p role="alert" className="mb-3 text-sm text-destructive-foreground">
              {failure}
            </p>
          ) : null}
          {conflicts === undefined ? (
            query.failure ? (
              <Button variant="outline" size="sm" onClick={query.refresh}>
                <T>Retry</T>
              </Button>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">
                <T>Loading conflicts…</T>
              </p>
            )
          ) : conflicts.length === 0 ? (
            <p role="status" className="text-sm text-muted-foreground">
              <T>No conflicts left.</T>
            </p>
          ) : (
            <ul className="grid gap-6">
              {conflicts.map((conflict) => {
                const disabled = !canResolve || busy !== null;
                return (
                  <li key={conflict.conflictId} className="grid gap-2">
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Version title={gt`Spaces`} text={conflict.spaces?.text ?? null} />
                      <Version title={gt`Google Doc`} text={conflict.google?.text ?? null} />
                    </div>
                    {conflict.spaces?.text && conflict.spaces.text === conflict.google?.text ? (
                      <p className="text-xs text-muted-foreground">
                        <T>
                          The words match. Only the formatting differs, such as bold, italic, a
                          link, or the list or heading level.
                        </T>
                      </p>
                    ) : null}
                    {conflict.canKeepSpaces ? null : (
                      <p className="text-xs text-muted-foreground">
                        <T>T2 Code can't change this part of the Google Doc.</T>
                      </p>
                    )}
                    <div className="grid auto-cols-fr grid-flow-col gap-2">
                      {conflict.canKeepSpaces ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={disabled}
                          onClick={() => void keep(conflict, "spaces")}
                        >
                          <T>Keep Spaces</T>
                        </Button>
                      ) : null}
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        onClick={() => void keep(conflict, "google")}
                      >
                        <T>Keep Google</T>
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
