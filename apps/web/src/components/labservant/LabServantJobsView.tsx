import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  LabServantJobDetail,
  LabServantJobStep,
  LabServantJobSummary,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { T, useGT, Var } from "gt-react";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  MinusIcon,
  SquareIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { labservantPlainOutput } from "./environment/labservantEnvironment.logic";
import { isLabServantJobActive } from "./labservantPage.logic";
import { labservantAct, labservantOutput, labservantRead } from "./labservantState";
import {
  LabServantEmpty,
  LabServantJobStateWord,
  LabServantRelativeTime,
  reportLabServantFailure,
} from "./labservantUi";

/** A job in the list's own shape: what it ran on, its state in a word, and what it is at. */
export function LabServantJobListItem({
  job,
  targetName,
  current,
  onSelect,
}: {
  readonly job: LabServantJobSummary;
  readonly targetName: string;
  readonly current: boolean;
  readonly onSelect: (jobId: string) => void;
}) {
  const now = job.currentStep?.message ?? job.summary ?? job.error ?? "";
  return (
    <li className={cn("rounded-lg", current ? "bg-accent" : undefined)}>
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset",
          current ? undefined : "hover:bg-accent/50",
        )}
        onClick={() => onSelect(job.id)}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{targetName}</span>
          <LabServantJobStateWord status={job.status} />
        </span>
        <span className="truncate text-sm text-foreground">{job.title}</span>
        <span className="flex min-w-0 gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{now}</span>
          <span className="shrink-0">
            <LabServantRelativeTime value={job.finishedAt ?? job.startedAt ?? job.createdAt} />
          </span>
        </span>
      </button>
    </li>
  );
}

/** One job told as its steps; a step's output streams in while it is open. */
export function LabServantJobFeed({
  environmentId,
  job,
  targetName,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly job: LabServantJobSummary;
  readonly targetName: string;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const read = useAtomCommand(labservantRead, { reportFailure: false });
  const act = useAtomCommand(labservantAct, { reportFailure: false });
  const canAct = useAtomValue(labservantAct.permissionAtom(environmentId));
  const [detail, setDetail] = useState<LabServantJobDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const load = useEffectEvent((jobId: string, isCurrent: () => boolean) => {
    void read({ environmentId, input: { _tag: "job", jobId } }).then((result) => {
      if (!isCurrent()) return;
      if (result._tag === "Success" && result.value._tag === "job") {
        setDetail(result.value.job);
        setError(null);
      } else if (result._tag === "Failure") {
        setError(gt("Could not load the job's steps."));
      }
    });
  });
  // A step starting or ending changes the summary; its steps are read again then.
  const progress = `${job.status}:${job.currentStep?.index ?? ""}:${job.stepCount}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the job's steps from the server whenever its summary says a step started or ended
  useEffect(() => {
    let current = true;
    load(job.id, () => current && progress !== "");
    return () => {
      current = false;
    };
  }, [job.id, progress]);

  const active = isLabServantJobActive(job);
  const stoppable = active && (job.cancellable || job.interruptible);
  const stop = async () => {
    if (busy) return;
    setBusy(true);
    const confirmed = await (requestConfirmDialog(
      job.cancellable
        ? gt("Stop {title}? It stops after the current step; setup can resume later.", {
            title: job.title,
          })
        : gt("Stop {title}? Its running command is ended.", { title: job.title }),
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return setBusy(false);
    const result = await act({ environmentId, input: { _tag: "job.stop", jobId: job.id } });
    setBusy(false);
    reportLabServantFailure(gt("Could not stop the job"), result);
  };
  const toggle = (index: number) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  const startedMs = Date.parse(job.startedAt ?? job.createdAt);
  const tookMs = job.finishedAt === undefined ? null : Date.parse(job.finishedAt) - startedMs;
  const steps = detail?.id === job.id ? detail.steps : null;

  return (
    <article
      aria-label={job.title}
      data-labservant-job={job.id}
      className="mx-auto flex w-full max-w-5xl min-w-0 flex-col px-5 pt-5 pb-10"
    >
      <header className="space-y-1">
        <Button
          size="sm"
          variant="ghost"
          className="-ms-2.5 @3xl:hidden"
          onClick={onBack}
          aria-label={gt("Back to the list of jobs")}
        >
          <ArrowLeftIcon />
          <T context="noun, the list of LabServant jobs">Jobs</T>
        </Button>
        <div className="flex items-center gap-2">
          <h2 className="min-w-0 flex-1 text-base font-semibold break-words">{job.title}</h2>
          <LabServantJobStateWord status={job.status} />
          {stoppable ? (
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={busy || !canAct}
              onClick={() => void stop()}
            >
              <SquareIcon className="size-2.5 fill-current" />
              {gt("Stop")}
            </Button>
          ) : null}
        </div>
        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          <span>{targetName}</span>
          <span aria-hidden>·</span>
          <span>
            <T>
              started{" "}
              <Var>
                <LabServantRelativeTime value={job.startedAt ?? job.createdAt} />
              </Var>
            </T>
          </span>
          {tookMs === null ? null : (
            <>
              <span aria-hidden>·</span>
              <span>{gt("took {duration}", { duration: formatDuration(tookMs) })}</span>
            </>
          )}
        </p>
      </header>

      {job.status === "failed" && job.error !== undefined ? (
        <p
          role="alert"
          className="mt-4 rounded-lg border border-destructive/24 bg-destructive/4 px-3 py-2 text-sm break-words whitespace-pre-wrap text-destructive-foreground"
        >
          {job.error}
        </p>
      ) : job.summary === undefined ? null : (
        <p className="mt-4 text-sm break-words whitespace-pre-wrap">{job.summary}</p>
      )}

      {error !== null ? (
        <p className="mt-4 text-xs text-destructive">{error}</p>
      ) : steps === null ? (
        <p className="mt-4 text-xs text-muted-foreground" role="status">
          <T>Loading steps…</T>
        </p>
      ) : (
        <ol aria-label={gt("Steps")} className="mt-4 flex flex-col gap-1">
          {steps.map((step, index) => (
            <JobStepRow
              // oxlint-disable-next-line react/no-array-index-key -- steps are an append-only list addressed by index
              key={index}
              environmentId={environmentId}
              jobId={job.id}
              index={index}
              step={step}
              detail={job.currentStep?.index === index ? job.currentStep.detail : undefined}
              open={open.has(index)}
              onToggle={() => toggle(index)}
            />
          ))}
        </ol>
      )}
    </article>
  );
}

const STEP_MARK = {
  running: <Spinner className="size-3.5" />,
  done: <CheckIcon className="size-3.5 text-muted-foreground" />,
  failed: <CircleAlertIcon className="size-3.5 text-destructive" />,
  skipped: <MinusIcon className="size-3.5 text-muted-foreground" />,
} as const;

function JobStepRow({
  environmentId,
  jobId,
  index,
  step,
  detail,
  open,
  onToggle,
}: {
  readonly environmentId: EnvironmentId;
  readonly jobId: string;
  readonly index: number;
  readonly step: LabServantJobStep;
  readonly detail: string | undefined;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const hasOutput = step.outputSize > 0 || step.status === "running";
  const took =
    step.finishedAt === undefined ? null : Date.parse(step.finishedAt) - Date.parse(step.time);
  return (
    <li className="min-w-0">
      <button
        type="button"
        disabled={!hasOutput}
        aria-expanded={hasOutput ? open : undefined}
        className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm enabled:cursor-pointer enabled:hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset"
        onClick={onToggle}
      >
        <span aria-hidden className="grid size-4 shrink-0 place-items-center">
          {STEP_MARK[step.status]}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            step.status === "skipped" ? "text-muted-foreground" : undefined,
          )}
        >
          {step.message}
          {detail === undefined ? null : (
            <span className="ms-2 text-xs text-muted-foreground">{detail}</span>
          )}
        </span>
        {took === null ? null : (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {formatDuration(took)}
          </span>
        )}
        {hasOutput ? (
          <ChevronRightIcon
            aria-label={open ? gt("Hide output") : gt("Show output")}
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground",
              open ? "rotate-90" : undefined,
            )}
          />
        ) : null}
      </button>
      {open && hasOutput ? (
        <StepOutput environmentId={environmentId} jobId={jobId} index={index} />
      ) : null}
    </li>
  );
}

/** Mounted only while open, so output streams only while someone reads it. */
function StepOutput({
  environmentId,
  jobId,
  index,
}: {
  readonly environmentId: EnvironmentId;
  readonly jobId: string;
  readonly index: number;
}) {
  const output = useEnvironmentQuery(
    labservantOutput({ environmentId, input: { _tag: "job", jobId, step: index } }),
  );
  return (
    <pre className="ms-8 mt-1 mb-2 max-h-96 overflow-auto rounded-md bg-muted/48 p-3 font-mono text-xs break-words whitespace-pre-wrap">
      {output.error ? (
        <span className="text-destructive">{output.error}</span>
      ) : output.data === null ? (
        <span className="text-muted-foreground">
          <T>Loading output…</T>
        </span>
      ) : output.data === "" ? (
        <span className="text-muted-foreground">
          <T>No output yet.</T>
        </span>
      ) : (
        labservantPlainOutput(output.data)
      )}
    </pre>
  );
}

export function LabServantNoJob({ onBack }: { readonly onBack: () => void }) {
  const gt = useGT();
  return (
    <LabServantEmpty
      title={gt("This job is not here")}
      description={
        <T>
          LabServant keeps the newest jobs only.{" "}
          <button
            type="button"
            className="cursor-pointer underline underline-offset-2 hover:text-foreground"
            onClick={onBack}
          >
            Back to the jobs
          </button>
        </T>
      }
    />
  );
}
