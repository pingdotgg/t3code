import { T } from "gt-react";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  FileCodeIcon,
  ShieldCheckIcon,
  TargetIcon,
} from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { cn } from "~/lib/utils";

import type { WorkLogEntry } from "../../../session-logic";
import {
  summarizeEvidence,
  type CheckOutcome,
  type EvidenceCheck,
  type EvidenceGoalInput,
  type EvidenceGoalStatus,
  type EvidenceFile,
} from "./evidenceLogic";

function SourceRef({
  sourceId,
  onSourceClick,
  children,
}: {
  readonly sourceId: string;
  readonly onSourceClick: ((sourceId: string) => void) | undefined;
  readonly children: ReactNode;
}) {
  return onSourceClick === undefined ? (
    <span data-evidence-source-id={sourceId}>{children}</span>
  ) : (
    <button
      type="button"
      data-evidence-source-id={sourceId}
      onClick={() => onSourceClick(sourceId)}
      className="rounded-sm underline decoration-dotted underline-offset-2 hover:text-foreground"
    >
      {children}
    </button>
  );
}

function OutcomeLabel({ outcome }: { readonly outcome: CheckOutcome }) {
  switch (outcome) {
    case "passed":
      return (
        <span className="text-diff-addition-foreground">
          <T>Passed</T>
        </span>
      );
    case "failed":
      return (
        <span className="text-destructive">
          <T>Failed</T>
        </span>
      );
    case "unknown":
      return (
        <span className="text-muted-foreground">
          <T>Not recorded</T>
        </span>
      );
  }
}

function CheckRow({
  check,
  onSourceClick,
}: {
  readonly check: EvidenceCheck;
  readonly onSourceClick: ((sourceId: string) => void) | undefined;
}) {
  return (
    <li className="flex min-w-0 items-baseline gap-1.5">
      <span aria-hidden className="size-1.5 shrink-0 translate-y-[-1px] rounded-full bg-muted-foreground/50" />
      <code className="min-w-0 flex-1 truncate font-mono">{check.command}</code>
      <span className="shrink-0 text-muted-foreground">
        <OutcomeLabel outcome={check.outcome} />
      </span>
      {check.isVerification ? (
        <span className="shrink-0 text-muted-foreground/60">
          <T>Check</T>
        </span>
      ) : null}
      <SourceRef sourceId={check.sourceId} onSourceClick={onSourceClick}>
        <T>Activity log</T>
      </SourceRef>
    </li>
  );
}

function FileRow({
  file,
  onSourceClick,
}: {
  readonly file: EvidenceFile;
  readonly onSourceClick: ((sourceId: string) => void) | undefined;
}) {
  return (
    <li className="flex min-w-0 items-baseline gap-1.5">
      <code className="min-w-0 flex-1 truncate font-mono">{file.path}</code>
      {file.operation ? (
        <span className="shrink-0 text-muted-foreground/60">{file.operation}</span>
      ) : null}
      {file.sourceIds.map((sourceId) => (
        <SourceRef key={sourceId} sourceId={sourceId} onSourceClick={onSourceClick}>
          <T>Activity log</T>
        </SourceRef>
      ))}
    </li>
  );
}

function GoalLabel({ status }: { readonly status: EvidenceGoalStatus }) {
  switch (status) {
    case "active":
      return <T>Active</T>;
    case "paused":
      return <T>Paused</T>;
    case "blocked":
      return <T>Blocked</T>;
    case "usage_limited":
      return <T>Usage limited</T>;
    case "budget_limited":
      return <T>Budget limited</T>;
    case "complete":
      return <T>Complete</T>;
    case "unknown":
      return <T>Not recorded</T>;
  }
}

/**
 * Per-turn, on-demand evidence card. It reads the activity log and only reports
 * what was recorded; it never runs commands and never shows a confidence score.
 * Collapsed by default so explanations stay out of the way until asked for.
 */
export function EvidenceCard(props: {
  /** Activity-log entries already scoped to this turn (see entriesForRun). */
  readonly entries: readonly WorkLogEntry[];
  /** The thread's goal, when the integration has one. */
  readonly goal?: EvidenceGoalInput | null;
  /** Wire this to scroll/select the activity-log row for the source id. */
  readonly onSourceClick?: (sourceId: string) => void;
  readonly className?: string;
}) {
  const summary = useMemo(
    () => summarizeEvidence(props.entries, props.goal),
    [props.entries, props.goal],
  );

  return (
    <details
      data-evidence-card="true"
      className={cn(
        "group mx-auto w-full min-w-0 max-w-(--chat-content-max-width) px-1 text-xs",
        props.className,
      )}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
        />
        <ShieldCheckIcon aria-hidden className="size-3.5 shrink-0" />
        <T>Evidence</T>
        <span className="text-muted-foreground/60">
          <T>checks, files, goal</T>
        </span>
      </summary>
      <div className="space-y-2 pb-2 ps-5">
        {summary.checks.length > 0 ? (
          <section data-evidence-section="checks">
            <h3 className="mb-0.5 flex items-center gap-1 font-medium">
              <ShieldCheckIcon aria-hidden className="size-3" />
              <T>Claims to have run</T>
            </h3>
            <ul className="space-y-0.5">
              {summary.checks.map((check) => (
                <CheckRow
                  key={check.sourceId}
                  check={check}
                  onSourceClick={props.onSourceClick}
                />
              ))}
            </ul>
          </section>
        ) : null}

        {summary.files.length > 0 ? (
          <section data-evidence-section="files">
            <h3 className="mb-0.5 flex items-center gap-1 font-medium">
              <FileCodeIcon aria-hidden className="size-3" />
              <T>Files touched</T>
            </h3>
            <ul className="space-y-0.5">
              {summary.files.map((file) => (
                <FileRow
                  key={file.path}
                  file={file}
                  onSourceClick={props.onSourceClick}
                />
              ))}
            </ul>
          </section>
        ) : null}

        <section data-evidence-section="goal">
          <h3 className="mb-0.5 flex items-center gap-1 font-medium">
            <TargetIcon aria-hidden className="size-3" />
            <T>Goal</T>
          </h3>
          {summary.goal === null ? (
            <p className="text-muted-foreground">
              <T>No goal for this turn</T>
            </p>
          ) : (
            <p className="text-muted-foreground">
              <GoalLabel status={summary.goal.status} />
              {summary.goal.objective ? ` — ${summary.goal.objective}` : null}
              {" "}
              <SourceRef sourceId={summary.goal.sourceId} onSourceClick={props.onSourceClick}>
                <T>Activity log</T>
              </SourceRef>
            </p>
          )}
        </section>

        {summary.looksDoneButIsnt ? (
          <div
            role="status"
            data-evidence-nudge="true"
            className="flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-destructive"
          >
            <CircleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
            <p>
              <T>
                Looks done but isn&apos;t: files changed this turn, but no test or check command was
                recorded. Verify the result before relying on it.
              </T>
            </p>
          </div>
        ) : null}
      </div>
    </details>
  );
}
