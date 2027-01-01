import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BunnyClaim, BunnyClaimId } from "@t3tools/contracts/bunny";
import { T, useGT } from "gt-react";
import { CheckCircle2Icon, ExternalLinkIcon, RotateCcwIcon, XCircleIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";

export function BunnyClaimCard(props: {
  readonly claim: BunnyClaim;
  readonly busy: boolean;
  readonly onDecide: (input: {
    readonly claimId: BunnyClaimId;
    readonly action: "claim" | "rework";
    readonly feedback?: string;
  }) => void;
  readonly onOpenWorker: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const [reworkOpen, setReworkOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const { claim } = props;

  return (
    <div className="rounded-lg border border-border bg-background p-3 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-2">
            <span className="rounded bg-warning-surface px-1.5 py-0.5 text-3xs font-medium uppercase text-warning-foreground">
              <T>Pending Claim</T>
            </span>
            <h3 className="truncate text-xs font-semibold">{claim.title}</h3>
          </div>
          <p className="text-2xs text-muted-foreground">{claim.goal}</p>
        </div>
        <Button variant="ghost" size="xs" onClick={() => props.onOpenWorker(claim.workerThreadId)}>
          <ExternalLinkIcon className="mr-1 size-3" />
          <T>Worker / Diff</T>
        </Button>
      </div>

      <p className="mt-2 text-xs text-foreground/90">{claim.verificationSummary}</p>

      {claim.acceptanceChecklist.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {claim.acceptanceChecklist.map((check) => (
            <li
              key={`${claim.id}:check:${check.item}`}
              className="flex items-start gap-1.5 text-2xs"
            >
              {check.passed ? (
                <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-success" />
              ) : (
                <XCircleIcon className="mt-0.5 size-3.5 shrink-0 text-error" />
              )}
              <span className={check.passed ? "text-foreground/85" : "text-error-foreground"}>
                {check.item}
                {check.note ? `: ${check.note}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {claim.deliverables.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {claim.deliverables.map((deliverable) => (
            <span
              key={deliverable.id}
              className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
            >
              {deliverable.path ?? deliverable.title}
            </span>
          ))}
        </div>
      ) : null}

      {reworkOpen ? (
        <div className="mt-2 flex items-center gap-1.5">
          <input
            type="text"
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            placeholder={gt`One-line rework feedback...`}
            className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
          />
          <Button
            size="xs"
            variant="destructive"
            disabled={props.busy}
            onClick={() => {
              props.onDecide({
                claimId: claim.id,
                action: "rework",
                ...(feedback.trim() ? { feedback: feedback.trim() } : {}),
              });
              setReworkOpen(false);
              setFeedback("");
            }}
          >
            <T>Send</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setReworkOpen(false)}>
            <T>Cancel</T>
          </Button>
        </div>
      ) : (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={props.busy}
            onClick={() => props.onDecide({ claimId: claim.id, action: "claim" })}
          >
            <CheckCircle2Icon className="mr-1 size-3" />
            <T>Claim to /library</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={props.busy}
            onClick={() => setReworkOpen(true)}
          >
            <RotateCcwIcon className="mr-1 size-3" />
            <T>Request Rework</T>
          </Button>
        </div>
      )}
    </div>
  );
}
