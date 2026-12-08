import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useQuietThreadShell } from "../../state/entities";
import { useEffect, useState } from "react";
import { T } from "gt-react";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useWorkstreamDrafts } from "./actionState";
import { useWorkstreamMoves } from "./operations";
import { Button } from "../../components/ui/button";
function Assignment({ id }: { id: string }) {
  const assignment = useWorkstreamDrafts((s) => s.assignments[id]);
  const promoted = useComposerDraftStore((s) => s.getPromotedDraftRedirect(DraftId.make(id)));
  const direct = useQuietThreadShell(
    assignment ? scopeThreadRef(assignment.environmentId, assignment.threadId) : null,
  );
  const target = promoted ?? (direct ? scopeThreadRef(direct.environmentId, direct.id) : null);
  const move = useWorkstreamMoves();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- apply the owner's draft assignment only after the existing draft store reports promotion
  useEffect(() => {
    if (!assignment || !target) return;
    let cancelled = false;
    void move([{ ...target, tags: [] }], assignment.name).then((failures) => {
      if (cancelled) return;
      if (failures.length) setFailed(true);
      else
        useWorkstreamDrafts.setState((s) => {
          const assignments = { ...s.assignments };
          delete assignments[id];
          return { assignments };
        });
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry is an explicit signal to repeat the external tag write.
  }, [id, assignment, target, move, retry]);
  return failed ? (
    <div className="space-y-2 p-2 text-xs text-destructive" role="alert">
      <p>
        <T>The thread opened, but adding it to the workstream failed.</T>
      </p>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setFailed(false);
          setRetry((n) => n + 1);
        }}
      >
        <T>Retry</T>
      </Button>
    </div>
  ) : null;
}
export function PendingDraftTags() {
  const assignments = useWorkstreamDrafts((s) => s.assignments);
  return (
    <>
      {Object.keys(assignments).map((id) => (
        <Assignment key={id} id={id} />
      ))}
    </>
  );
}
