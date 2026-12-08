import { useAtomCommand } from "../../state/use-atom-command";
import { commands, useWorkstreamState } from "./state";
import { dictionary } from "./dictionary";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useWorkstreamNavigation } from "./Chrome";
import { useWorkstreamAvailability } from "./availability";
import { useState } from "react";
import { T, useGT } from "gt-react";
import type { WorkstreamThread } from "@t3tools/contracts";
import { validWorkstreamName } from "@t3tools/client-runtime/mtalk/workstreams";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Button } from "../../components/ui/button";
import { useWorkstreamMoves } from "./operations";
import { renameWorkstreamThreads, renameMerge } from "./operations.logic";
import { useWorkstreams } from "./hooks";
export function OrganizeDialog({
  threads,
  rename,
  close,
}: {
  threads: readonly WorkstreamThread[];
  rename?: string;
  close: () => void;
}) {
  const data = useWorkstreams();
  const move = useWorkstreamMoves();
  const renameRecords = useAtomCommand(commands.rename, { reportFailure: false });
  const ids = useConnectedEnvironmentIds();
  const operable = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const canMove = threads.some(
    (t) => ids.includes(t.environmentId) && operable.has(t.environmentId),
  );
  const [recordError, setRecordError] = useState(false);
  const go = useWorkstreamNavigation();
  const gt = useGT();
  const [name, setName] = useState(rename ?? "");
  const [merge, setMerge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<readonly WorkstreamThread[] | null>(null);
  const [retryMerge, setRetryMerge] = useState(false);
  const [retryName, setRetryName] = useState<string | null | undefined>(undefined);
  // `confirm` answers the merge prompt; `retry` repeats the last operation on its failed threads only.
  const apply = async (target: string | null | undefined, confirm = false, retry = false) => {
    target = typeof target === "string" ? target.trim() : target;
    if (typeof target === "string" && !validWorkstreamName(target)) return;
    const merging = renameMerge(
      target,
      confirm,
      retry ? { name: retryName, merge: retryMerge } : { name: undefined, merge: false },
      data.workstreams.some((w) => w.name === target && w.name !== rename),
    );
    if (
      rename &&
      target !== rename &&
      data.workstreams.some((w) => w.name === target) &&
      !confirm
    ) {
      setMerge(true);
      return;
    }
    setBusy(true);
    const moving = retry && Object.is(target, retryName) && failed?.length ? failed : threads;
    let missing: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">[];
    let recordsMoved = true;
    if (rename && typeof target === "string" && target !== rename) {
      const result = await renameWorkstreamThreads(
        moving,
        { from: rename, to: target, merge: merging },
        {
          organizer: data.organizer,
          machines: [...data.machineStatuses.keys()].filter(
            (id) => ids.includes(id) && operable.has(id),
          ),
          move,
          rename: (id, input) => renameRecords({ environmentId: id, input }),
        },
      );
      missing = result.missing;
      recordsMoved = !result.recordError;
      if (recordsMoved && !missing.length)
        useWorkstreamState.setState((s) => {
          const briefs = dictionary(s.briefs);
          const goals = dictionary(s.goals);
          if (!merging || !briefs[target]) {
            briefs[target] = briefs[rename] ? { ...briefs[rename]!, name: target } : null;
          }
          if (!merging || !goals[target]) goals[target] = goals[rename] ?? null;
          delete briefs[rename];
          delete goals[rename];
          const briefMissing = new Map(s.briefMissing);
          const sourceMissing = briefMissing.get(rename);
          briefMissing.delete(rename);
          if (briefs[target]) briefMissing.delete(target);
          else if (!merging && sourceMissing !== undefined) briefMissing.set(target, sourceMissing);
          return { briefs, goals, briefMissing };
        });
    } else missing = await move(moving, target);
    // Recorded after the await so edits made while it ran can't change what Retry repeats.
    setRetryName(target);
    setRetryMerge(merging);
    setRecordError(!recordsMoved);
    setBusy(false);
    if (!missing.length && recordsMoved) {
      if (rename && typeof target === "string") void go(target);
      close();
    } else
      setFailed(
        missing.length
          ? threads.filter((t) =>
              missing.some((m) => m.threadId === t.threadId && m.environmentId === t.environmentId),
            )
          : null,
      );
  };
  const similar = data.workstreams.find(
    (w) => w.name.toLowerCase() === name.trim().toLowerCase() && w.name !== name,
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogTitle>{rename ? gt`Rename workstream` : gt`Move to workstream`}</DialogTitle>
        <DialogDescription>
          <T>Names match exactly, including case. Only loaded threads change.</T>
        </DialogDescription>
        <div className="space-y-3 py-4">
          <Input
            aria-label={gt`Workstream name`}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setRecordError(false);
              setRetryName(undefined);
              setRetryMerge(false);
              setMerge(false);
              setFailed(null);
            }}
            maxLength={60}
          />
          {!validWorkstreamName(name) && name ? (
            <p className="text-xs text-destructive">
              <T>
                Use 1–60 characters, with no line breaks or / \ ? # %. The names “-”, “ungrouped”,
                “.” and “..” are reserved.
              </T>
            </p>
          ) : null}
          {similar ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setName(similar.name);
                setRecordError(false);
                setRetryName(undefined);
                setRetryMerge(false);
                setFailed(null);
                setMerge(false);
              }}
            >
              {similar.name}
            </Button>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {data.workstreams.map((w) => (
              <Button
                key={w.name}
                variant="outline"
                size="sm"
                onClick={() => {
                  setName(w.name);
                  setRecordError(false);
                  setRetryName(undefined);
                  setRetryMerge(false);
                  setFailed(null);
                  setMerge(false);
                }}
              >
                {w.name}
              </Button>
            ))}
          </div>
          {merge ? (
            <p>
              <T>Merge into this workstream? Move threads back by hand to undo.</T>
            </p>
          ) : null}
          {recordError ? (
            <div role="alert">
              <T>Couldn’t move the saved brief. Retry to finish renaming.</T>
              <Button
                disabled={busy || !canMove}
                onClick={() => {
                  void apply(retryName, true, true);
                }}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}
          {failed ? (
            <div role="alert">
              <p>{gt`Changed ${{ count: threads.length - failed.length }} of ${{ total: threads.length }} threads. These failed:`}</p>
              {failed.map((t) => (
                <MoveFailure key={`${t.environmentId}:${t.threadId}`} thread={t} />
              ))}
              <Button
                disabled={busy || !canMove}
                onClick={() => {
                  void apply(retryName, true, true);
                }}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          {!rename ? (
            <Button
              variant="outline"
              disabled={busy || !canMove}
              onClick={() => {
                setFailed(null);
                void apply(null);
              }}
            >
              <T>Remove from workstream</T>
            </Button>
          ) : null}
          {!rename ? (
            <Button
              variant="outline"
              disabled={busy || !canMove}
              onClick={() => {
                void apply(undefined);
              }}
            >
              <T>Let the rules place it</T>
            </Button>
          ) : null}
          <Button
            disabled={busy || !canMove || !validWorkstreamName(name)}
            onClick={() => {
              void apply(name, merge);
            }}
          >
            {merge ? gt`Merge` : gt`Save`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function MoveFailure({ thread }: { thread: WorkstreamThread }) {
  const a = useWorkstreamAvailability(thread.environmentId);
  return (
    <p>
      {thread.title} · {a.label} · {a.reason}
    </p>
  );
}
