import { T, useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";
import type { SpaceImageInsertion, SpaceImageUploads } from "@t2code/client-runtime/spaces";
import type { SpacePageTarget } from "@t2code/contracts/spaces";
import { Button } from "~/components/ui/button";
import type { SpaceMediaIntake } from "./spaceMediaIntake";

/**
 * Uploads that are not on their way into the page: failed, recovered after a restart, or placed
 * but not yet saved. Uploads in flight show their own placeholder in the page.
 */
export function SpaceUploadStatus({
  owner,
  intake,
  pageKey,
  insertion,
  writable,
}: {
  readonly owner: SpaceImageUploads;
  readonly intake: SpaceMediaIntake;
  readonly pageKey: SpacePageTarget;
  readonly insertion: () => SpaceImageInsertion;
  readonly writable: boolean;
}) {
  const gt = useGT();
  const state = useSyncExternalStore(owner.subscribe, owner.getSnapshot);
  const active = useSyncExternalStore(intake.subscribe, intake.getSnapshot);
  const [localError, setLocalError] = useState<unknown>(null);
  const run = (operation: Promise<unknown>) => {
    setLocalError(null);
    void operation.catch(setLocalError);
  };
  const inFlight = new Set(active.flatMap((entry) => (entry.recordId ? [entry.recordId] : [])));
  const records =
    active.some((entry) => entry.recordId === null) || !state.hydrated
      ? []
      : state.records.filter(
          (record) =>
            record.key.environmentId === pageKey.environmentId &&
            record.key.pageId === pageKey.pageId &&
            !inFlight.has(record.id),
        );
  if (records.length === 0) return null;
  const error = localError ?? state.error;
  const idle = writable && !state.busy;
  return (
    <div role="status" className="space-y-2 rounded-lg border bg-muted/40 p-3 text-sm">
      {error ? (
        <p role="alert" className="text-destructive-foreground">
          {error instanceof Error ? error.message : String(error)}
        </p>
      ) : null}
      {records.map((record) => (
        <div key={record.id} className="space-y-2">
          <p>
            {record.intent.name}
            {record.phase === "drafted" ? gt` was added. Save the page to finish.` : null}
            {record.phase === "ready" || record.phase === "preparing"
              ? gt` is uploaded but not yet added to the page.`
              : null}
            {["original", "minting", "upload"].includes(record.phase)
              ? gt` has not finished uploading.`
              : null}
          </p>
          <div className="flex flex-wrap gap-2">
            {["original", "upload", "minting"].includes(record.phase) ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!idle}
                onClick={() => intake.resume(record.id, record.intent.name)}
              >
                <T>Retry upload</T>
              </Button>
            ) : null}
            {["ready", "preparing"].includes(record.phase) ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!idle}
                onClick={() => intake.resume(record.id, record.intent.name)}
              >
                {record.replacement ? gt`Replace media` : gt`Add to page`}
              </Button>
            ) : null}
            {error && record.handle ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!idle}
                onClick={() => run(owner.recover(record.id))}
              >
                <T>Check upload</T>
              </Button>
            ) : null}
            {error &&
            !["original", "minting", "preparing"].includes(record.phase) &&
            !insertion().state().pending ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!idle}
                onClick={() => run(owner.newAttempt(record.id, insertion()))}
              >
                <T>Upload again</T>
              </Button>
            ) : null}
            {record.phase === "preparing" ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!idle}
                onClick={() => run(owner.reselectPlacement(record.id, insertion()))}
              >
                <T>Choose placement again</T>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              disabled={state.busy || ["minting", "preparing"].includes(record.phase)}
              onClick={() => run(owner.release(record.id, insertion()))}
            >
              <T>Discard</T>
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
