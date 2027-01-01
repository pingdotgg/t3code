import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BunnyClaim, BunnyInboxItem, BunnySnapshot } from "@t3tools/contracts/bunny";
import { T, useGT, Var } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { useBunnyCommands } from "./bunnyHooks";

type StatusEntry =
  | { readonly kind: "gate"; readonly key: string; readonly item: BunnyInboxItem }
  | { readonly kind: "claim"; readonly key: string; readonly claim: BunnyClaim };

export function BunnyComposerStatusBar(props: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: BunnySnapshot;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const commands = useBunnyCommands();
  const [cursor, setCursor] = useState(0);
  const [reworkOpen, setReworkOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  const gates = props.snapshot.inbox.filter(
    (item) =>
      item.status !== "resolved" &&
      (item.severity === "urgent_gate" || item.severity === "stall_alert"),
  );
  const claims = props.snapshot.claims.filter((claim) => claim.status === "pending");

  const entries: ReadonlyArray<StatusEntry> = [
    ...gates.map((item) => ({ kind: "gate" as const, key: item.id, item })),
    ...claims.map((claim) => ({ kind: "claim" as const, key: claim.id, claim })),
  ];

  if (entries.length === 0) return null;

  const activeIndex = cursor % entries.length;
  const active = entries[activeIndex]!;

  const handleConfirmClaim = async (claim: BunnyClaim) => {
    setBusy(true);
    try {
      await commands.decideClaim({
        environmentId: props.environmentId,
        input: { claimId: claim.id, action: "claim" },
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSendRework = async (claim: BunnyClaim) => {
    setBusy(true);
    try {
      await commands.decideClaim({
        environmentId: props.environmentId,
        input: {
          claimId: claim.id,
          action: "rework",
          ...(feedback.trim() ? { feedback: feedback.trim() } : {}),
        },
      });
      setFeedback("");
      setReworkOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-2 rounded-2xl border border-border bg-card/95 px-3 py-2 text-xs shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              active.kind === "gate" ? "bg-warning" : "bg-success",
            )}
            aria-hidden
          />
          <span className="shrink-0 font-medium text-foreground">
            {active.kind === "gate" ? <T>Needs approval</T> : <T>Verified result</T>}
          </span>
          <span className="min-w-0 truncate text-muted-foreground" dir="auto">
            {active.kind === "gate"
              ? active.item.summary
              : `${active.claim.title}: ${active.claim.verificationSummary}`}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {entries.length > 1 ? (
            <div className="mr-1 flex items-center gap-0.5 text-2xs text-muted-foreground tabular-nums">
              <span>
                <T>
                  <Var>{entries.length - 1}</Var> more
                </T>
              </span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Previous pending task`}
                onClick={() => {
                  setReworkOpen(false);
                  setCursor((prev) => (prev - 1 + entries.length) % entries.length);
                }}
              >
                <ChevronLeftIcon className="size-3.5" />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Next pending task`}
                onClick={() => {
                  setReworkOpen(false);
                  setCursor((prev) => (prev + 1) % entries.length);
                }}
              >
                <ChevronRightIcon className="size-3.5" />
              </Button>
            </div>
          ) : null}

          {active.kind === "gate" ? (
            <>
              <Button
                size="xs"
                variant="outline"
                onClick={() => props.onOpenThread(active.item.workerThreadId)}
              >
                <T>View task</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  void commands.resolveInboxItem({
                    environmentId: props.environmentId,
                    input: { id: active.item.id },
                  });
                }}
              >
                <T>Ignore</T>
              </Button>
            </>
          ) : (
            <>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => props.onOpenThread(active.claim.workerThreadId)}
              >
                <T>View task</T>
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => setReworkOpen((open) => !open)}
              >
                <T>Rework</T>
              </Button>
              <Button
                size="xs"
                disabled={busy}
                onClick={() => void handleConfirmClaim(active.claim)}
              >
                <T>Accept</T>
              </Button>
            </>
          )}
        </div>
      </div>

      {active.kind === "claim" && reworkOpen ? (
        <div className="mt-2 flex items-center gap-1.5">
          <input
            type="text"
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void handleSendRework(active.claim);
              }
            }}
            placeholder={gt`Tell the task what to adjust...`}
            className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
          />
          <Button size="xs" disabled={busy} onClick={() => void handleSendRework(active.claim)}>
            <T>Send</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setReworkOpen(false)}>
            <T>Cancel</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
