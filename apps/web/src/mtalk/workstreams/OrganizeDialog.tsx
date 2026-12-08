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
  const go = useWorkstreamNavigation();
  const gt = useGT();
  const [name, setName] = useState(rename ?? "");
  const [merge, setMerge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<readonly WorkstreamThread[] | null>(null);
  const [retryName, setRetryName] = useState<string | null | undefined>(undefined);
  const apply = async (target: string | null | undefined, confirm = false) => {
    if (typeof target === "string" && !validWorkstreamName(target)) return;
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
    setRetryName(target);
    const missing = await move(
      confirm && Object.is(target, retryName) ? (failed ?? threads) : threads,
      target,
    );
    setBusy(false);
    if (!missing.length) {
      if (rename && typeof target === "string") void go(target);
      close();
    } else
      setFailed(
        threads.filter((t) =>
          missing.some((m) => m.threadId === t.threadId && m.environmentId === t.environmentId),
        ),
      );
  };
  const similar = data.workstreams.find(
    (w) => w.name.toLowerCase() === name.toLowerCase() && w.name !== name,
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
              setMerge(false);
              setFailed(null);
            }}
            maxLength={61}
          />
          {!validWorkstreamName(name) && name ? (
            <p className="text-xs text-destructive">
              <T>Use 1–61 characters, with no line breaks. The name “-” is reserved.</T>
            </p>
          ) : null}
          {similar ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setName(similar.name);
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
          {failed ? (
            <div role="alert">
              <p>{gt`Changed ${{ count: threads.length - failed.length }} of ${{ total: threads.length }} threads. These failed:`}</p>
              {failed.map((t) => (
                <MoveFailure key={`${t.environmentId}:${t.threadId}`} thread={t} />
              ))}
              <Button
                disabled={busy}
                onClick={() => {
                  void apply(retryName, true);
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
              disabled={busy}
              onClick={() => {
                setFailed(null);
                void apply(null);
              }}
            >
              <T>Remove from workstream</T>
            </Button>
          ) : null}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              void apply(undefined);
            }}
          >
            <T>Let the rules place it</T>
          </Button>
          <Button
            disabled={busy || !validWorkstreamName(name)}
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
