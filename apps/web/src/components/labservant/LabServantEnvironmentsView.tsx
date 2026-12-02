import {
  type EnvironmentId,
  LABSERVANT_SOURCE_TARGET,
  type LabServantEnabledSnapshot,
  type LabServantEnvironment,
  type LabServantJobSummary,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { LabServantEnvironmentSections } from "./environment";
import { labservantClientName } from "./environment/labservantEnvironment.logic";
import {
  isLabServantJobActive,
  shortLabServantName,
  type LabServantTab,
} from "./labservantPage.logic";
import { LabServantStatusDot } from "./labservantUi";

/** The few health facts worth a glance in the list; the Health tab has the rest. */
function HealthChips({ environment }: { readonly environment: LabServantEnvironment }) {
  const gt = useGT();
  const health = environment.health;
  const chips: Array<{ key: string; label: string; variant: "warning" | "error" | "info" }> = [];
  if (environment.dev?.status === "running")
    chips.push({
      key: "dev",
      label: gt("dev", { $context: "the dev stack runs" }),
      variant: "info",
    });
  if (health !== undefined && health.pendingMigrations > 0)
    chips.push({
      key: "migrations",
      label: gt("{count, plural, one {# migration} other {# migrations}}", {
        count: health.pendingMigrations,
      }),
      variant: "warning",
    });
  if (health !== undefined && health.errorsLastHour > 0)
    chips.push({
      key: "errors",
      label: gt("{count, plural, one {# error} other {# errors}}", {
        count: health.errorsLastHour,
      }),
      variant: "error",
    });
  if (chips.length === 0) return null;
  return (
    <span className="flex shrink-0 gap-1">
      {chips.map((chip) => (
        <Badge key={chip.key} size="sm" variant={chip.variant}>
          {chip.label}
        </Badge>
      ))}
    </span>
  );
}

/** An environment row: semantic status dot, short name, client, branch/step, health chips, and launch buttons. */
export function LabServantEnvironmentListItem({
  environment,
  job,
  current,
  launchActions,
  onSelect,
}: {
  readonly environment: LabServantEnvironment;
  /** Its running job. */
  readonly job: LabServantJobSummary | undefined;
  readonly current: boolean;
  readonly launchActions: ReactNode;
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const branch = environment.git?.branch ?? environment.setupBranch ?? null;
  const step =
    job?.currentStep === undefined
      ? null
      : gt("{index}/{count} {message}", {
          index: job.currentStep.index + 1,
          count: job.stepCount,
          message: job.currentStep.message,
        });
  return (
    <li
      className={cn(
        "flex items-center gap-0.5 rounded-lg",
        current ? "bg-accent" : undefined,
        launchActions === null ? undefined : "pe-1",
      )}
    >
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset",
          current ? undefined : "hover:bg-accent/50",
        )}
        onClick={() => onSelect(environment.id)}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <LabServantStatusDot
            status={environment.status}
            busy={environment.activeJobId !== undefined}
          />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            {shortLabServantName(environment.name)}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {step ?? (
              <>
                {labservantClientName(environment)}
                {branch === null ? null : (
                  <>
                    {" · "}
                    <span className="font-mono">{branch}</span>
                  </>
                )}
              </>
            )}
          </span>
          {step === null ? <HealthChips environment={environment} /> : null}
        </span>
      </button>
      {launchActions}
    </li>
  );
}

/** The source checkout, listed in its own section above environments. */
export function LabServantSourceListItem({
  snapshot,
  current,
  launchActions,
  onSelect,
}: {
  readonly snapshot: LabServantEnabledSnapshot;
  readonly current: boolean;
  readonly launchActions: ReactNode;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const activeJob = snapshot.jobs.find(
    (job) => job.target === LABSERVANT_SOURCE_TARGET && isLabServantJobActive(job),
  );
  const step =
    activeJob?.currentStep === undefined
      ? null
      : gt("{index}/{count} {message}", {
          index: activeJob.currentStep.index + 1,
          count: activeJob.stepCount,
          message: activeJob.currentStep.message,
        });
  return (
    <li
      className={cn(
        "flex items-center gap-0.5 rounded-lg",
        current ? "bg-accent" : undefined,
        launchActions === null ? undefined : "pe-1",
      )}
    >
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset",
          current ? undefined : "hover:bg-accent/50",
        )}
        onClick={onSelect}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <LabServantStatusDot
            status={snapshot.source.ready ? "ready" : "failed"}
            busy={activeJob !== undefined}
          />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            <T>Source checkout</T>
          </span>
        </span>
        <span className="truncate font-mono text-xs text-muted-foreground">
          {step ?? snapshot.source.git?.branch ?? snapshot.source.path}
        </span>
      </button>
      {launchActions}
    </li>
  );
}

/** Thin wrapper around `LabServantEnvironmentSections` for a selected checkout in the panel. */
export function LabServantTargetPane({
  environmentId,
  target,
  environment,
  tab,
  onTab,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  /** An environment record id, or `"source"`. */
  readonly target: string;
  /** Null for the source checkout. */
  readonly environment: LabServantEnvironment | null;
  readonly tab: LabServantTab | undefined;
  readonly onTab: (tab: LabServantTab) => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  return (
    <section
      aria-label={environment?.name ?? gt("Source checkout")}
      className="flex min-h-full min-w-0 flex-col"
    >
      <LabServantEnvironmentSections
        environmentId={environmentId}
        target={target}
        {...(tab === undefined ? {} : { tab })}
        onTab={onTab}
        onBack={onBack}
        onViewLogs={() => onTab("logs")}
      />
    </section>
  );
}
