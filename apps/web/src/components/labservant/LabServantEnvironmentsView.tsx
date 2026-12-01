import {
  type EnvironmentId,
  LABSERVANT_SOURCE_TARGET,
  type LabServantEnabledSnapshot,
  type LabServantEnvironment,
  type LabServantJobSummary,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { LabServantEnvironmentSections } from "./environment";
import { labservantClientName } from "./environment/labservantEnvironment.logic";
import {
  labservantPaneTabs,
  shortLabServantName,
  type LabServantTab,
} from "./labservantPage.logic";
import { LabServantEnvironmentStateWord } from "./labservantUi";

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

/** An environment in the thread list's shape: client and state, its name, branch and what it is at. */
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
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{labservantClientName(environment)}</span>
          <LabServantEnvironmentStateWord
            status={environment.status}
            busy={environment.activeJobId !== undefined}
          />
        </span>
        <span className="truncate text-sm text-foreground">
          {shortLabServantName(environment.name)}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {step ?? (branch === null ? null : <span className="font-mono">{branch}</span>)}
          </span>
          {step === null ? <HealthChips environment={environment} /> : null}
        </span>
      </button>
      {launchActions}
    </li>
  );
}

/** The source checkout, listed above the environments it creates them from. */
export function LabServantSourceListItem({
  snapshot,
  current,
  onSelect,
}: {
  readonly snapshot: LabServantEnabledSnapshot;
  readonly current: boolean;
  readonly onSelect: () => void;
}) {
  const busy = snapshot.jobs.some(
    (job) => job.target === LABSERVANT_SOURCE_TARGET && job.status === "running",
  );
  return (
    <li className={cn("rounded-lg", current ? "bg-accent" : undefined)}>
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset",
          current ? undefined : "hover:bg-accent/50",
        )}
        onClick={onSelect}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            <T>Source checkout</T>
          </span>
          <LabServantEnvironmentStateWord
            status={snapshot.source.ready ? "ready" : "failed"}
            busy={busy}
          />
        </span>
        <span className="truncate font-mono text-xs text-foreground">
          {snapshot.source.git?.branch ?? snapshot.source.path}
        </span>
      </button>
    </li>
  );
}

const TAB_LABEL = {
  health: msg("Health", { $context: "tab: a LabServant environment's health checks" }),
  git: msg("Git", { $context: "tab" }),
  logs: msg("Logs", { $context: "tab: application log files" }),
  settings: msg("Settings", { $context: "tab: a LabServant environment's own settings" }),
} as const satisfies Record<LabServantTab, string>;

/**
 * An environment or the source checkout, as WorkflowPane shows what is beside a run: a tab bar,
 * then its sections, which bring its status, running job and actions as in a thread's panel.
 */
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
  const resolve = useMessages();
  const tabs = labservantPaneTabs(environment);
  // An environment still setting up opens on its status alone, as the sections do.
  const shown =
    tab !== undefined && tabs.includes(tab)
      ? tab
      : environment === null || environment.status === "ready"
        ? tabs[0]
        : undefined;
  return (
    <section
      aria-label={environment?.name ?? gt("Source checkout")}
      className="flex min-h-full min-w-0 flex-col"
    >
      <div className="sticky top-0 z-10 flex h-10 shrink-0 items-center gap-1 border-b bg-background ps-2 pe-2">
        <Button
          size="icon-xs"
          variant="ghost"
          className="@3xl:hidden"
          onClick={onBack}
          aria-label={gt("Back to the list of environments")}
        >
          <ArrowLeftIcon />
        </Button>
        <div
          role="tablist"
          aria-label={gt("Environment sections")}
          className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto"
        >
          {tabs.map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="tab"
              aria-selected={candidate === shown}
              className={cn(
                "shrink-0 cursor-pointer rounded-md px-2 py-1 text-xs",
                candidate === shown
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => onTab(candidate)}
            >
              {resolve(TAB_LABEL[candidate])}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" className="mx-auto w-full max-w-5xl min-w-0 flex-1 px-3 py-2">
        <LabServantEnvironmentSections
          environmentId={environmentId}
          target={target}
          {...(shown === undefined ? {} : { tab: shown })}
          {...(tabs.includes("logs") ? { onViewLogs: () => onTab("logs") } : {})}
        />
      </div>
    </section>
  );
}
