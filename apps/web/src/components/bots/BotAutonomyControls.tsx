import {
  DEFAULT_BOT_PROTECTED_DOMAINS,
  type BotAutonomyLevel,
  type BotAutonomyPolicy,
  type BotAutonomyPolicySetInput,
  type BotTrackedWorker,
  type BotTrackedWorkerState,
  type BotTrigger,
} from "@t3tools/contracts";
import { ChevronDownIcon, ChevronRightIcon, LockIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const MAX_RUNS_PER_DAY_CAP = 500;
const MAX_PROTECTED_DOMAIN_CHARS = 64;
const MAX_VISIBLE_WORKERS = 4;
const DEFAULT_PROTECTED_DOMAIN_SET = new Set(
  DEFAULT_BOT_PROTECTED_DOMAINS.map((domain) => domain.trim().toLowerCase()),
);

const LEVEL_OPTIONS: ReadonlyArray<{
  readonly value: BotAutonomyLevel;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "co-build",
    label: "Co-Build",
    description: "Builds interactively with you and confirms structural or external changes.",
  },
  {
    value: "co-pilot",
    label: "Co-Pilot",
    description: "Runs recurring checks and proposes ranked actions as Decision Cards.",
  },
  {
    value: "autopilot",
    label: "Autopilot",
    description: "Runs auto-allowed action classes end-to-end inside daily caps and guardrails.",
  },
];

const WORKER_STATE_BADGES: Readonly<
  Record<
    BotTrackedWorkerState,
    {
      readonly label: string;
      readonly variant: "info" | "warning" | "success" | "error" | "secondary";
    }
  >
> = {
  running: { label: "Running", variant: "info" },
  waiting_approval: { label: "Waiting approval", variant: "warning" },
  completed: { label: "Completed", variant: "success" },
  failed: { label: "Failed", variant: "error" },
  cancelled: { label: "Cancelled", variant: "secondary" },
};

const isActiveWorker = (worker: BotTrackedWorker): boolean =>
  worker.state === "running" || worker.state === "waiting_approval";

export interface BotAutonomyControlsProps {
  readonly policy: BotAutonomyPolicy;
  readonly triggers: ReadonlyArray<BotTrigger>;
  readonly workers: ReadonlyArray<BotTrackedWorker>;
  readonly disabled?: boolean;
  readonly defaultExpanded?: boolean;
  readonly onUpdatePolicy: (input: BotAutonomyPolicySetInput) => void;
}

export function BotAutonomyControls({
  policy,
  triggers,
  workers,
  disabled = false,
  defaultExpanded = true,
  onUpdatePolicy,
}: BotAutonomyControlsProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [runsDraft, setRunsDraft] = useState<{
    readonly syncedFrom: number;
    readonly value: number | null;
  } | null>(null);
  const [domainDraft, setDomainDraft] = useState("");
  const [addingDomain, setAddingDomain] = useState(false);

  const activeLevelOption =
    LEVEL_OPTIONS.find((option) => option.value === policy.level) ?? LEVEL_OPTIONS[0]!;
  const shownMaxRuns =
    runsDraft !== null && runsDraft.syncedFrom === policy.maxRunsPerDay
      ? runsDraft.value
      : policy.maxRunsPerDay;

  const enabledTriggersCount = triggers.filter((trigger) => trigger.enabled).length;
  const activeWorkers = workers.filter(isActiveWorker);
  const visibleWorkers =
    activeWorkers.length > 0
      ? activeWorkers.slice(0, MAX_VISIBLE_WORKERS)
      : workers.slice(0, MAX_VISIBLE_WORKERS);

  const summaryParts = [
    activeLevelOption.label,
    `${policy.maxRunsPerDay}/day`,
    ...(enabledTriggersCount > 0
      ? [`${enabledTriggersCount === 1 ? "1 trigger" : `${enabledTriggersCount} triggers`}`]
      : []),
    ...(activeWorkers.length > 0
      ? [`${activeWorkers.length === 1 ? "1 worker" : `${activeWorkers.length} workers`}`]
      : []),
  ];

  const updatePolicy = (patch: Omit<BotAutonomyPolicySetInput, "botId">) => {
    if (disabled) return;
    onUpdatePolicy({ botId: policy.botId, ...patch });
  };

  const commitMaxRuns = (value: number | null) => {
    if (value === null) {
      setRunsDraft(null);
      return;
    }
    const clamped = Math.min(MAX_RUNS_PER_DAY_CAP, Math.max(1, Math.round(value)));
    setRunsDraft({ syncedFrom: policy.maxRunsPerDay, value: clamped });
    if (clamped !== policy.maxRunsPerDay) {
      updatePolicy({ maxRunsPerDay: clamped });
    }
  };

  const removeAutoAllowedClass = (actionClass: string) => {
    updatePolicy({
      autoAllowedClasses: policy.autoAllowedClasses.filter((entry) => entry !== actionClass),
    });
  };

  const removeProtectedDomain = (domain: string) => {
    updatePolicy({
      protectedDomains: policy.protectedDomains.filter((entry) => entry !== domain),
    });
  };

  const addProtectedDomain = () => {
    const normalized = domainDraft.trim().toLowerCase();
    if (normalized.length === 0) return;
    const alreadyPresent = policy.protectedDomains.some(
      (entry) => entry.trim().toLowerCase() === normalized,
    );
    setDomainDraft("");
    setAddingDomain(false);
    if (alreadyPresent) return;
    updatePolicy({
      protectedDomains: [...policy.protectedDomains, normalized],
    });
  };

  const describeTrigger = (trigger: BotTrigger): string => {
    switch (trigger.kind) {
      case "interval":
        return trigger.everyMinutes !== null ? `Every ${trigger.everyMinutes}m` : "Interval";
      case "fixed_time":
        return trigger.timeOfDay ? `Daily ${trigger.timeOfDay}` : "Schedule";
      case "webhook":
        return "Webhook";
      case "worker_milestone":
        return "Worker callback";
    }
  };

  return (
    <div className="flex flex-col gap-2.5" data-slot="bot-autonomy-controls">
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="min-w-0 flex-1 truncate">{summaryParts.join(" · ")}</span>
        {expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0" />
        )}
      </button>

      {expanded ? (
        <div className="flex flex-col gap-3.5 pt-0.5">
          <div className="flex flex-col gap-1.5">
            <ToggleGroup
              aria-label={"Autonomy level"}
              value={[policy.level]}
              disabled={disabled}
              onValueChange={(next) => {
                const selected = next[0];
                if (
                  selected === "co-build" ||
                  selected === "co-pilot" ||
                  selected === "autopilot"
                ) {
                  if (selected !== policy.level) updatePolicy({ level: selected });
                }
              }}
            >
              {LEVEL_OPTIONS.map((option) => (
                <Toggle key={option.value} value={option.value}>
                  {option.label}
                </Toggle>
              ))}
            </ToggleGroup>
            <p className="text-xs text-muted-foreground">{activeLevelOption.description}</p>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-foreground">Max runs per day</span>
              <div className="w-28 shrink-0">
                <NumberField
                  size="sm"
                  min={1}
                  max={MAX_RUNS_PER_DAY_CAP}
                  step={1}
                  disabled={disabled}
                  value={shownMaxRuns}
                  onValueChange={(value) =>
                    setRunsDraft({ syncedFrom: policy.maxRunsPerDay, value })
                  }
                  onValueCommitted={commitMaxRuns}
                >
                  <NumberFieldGroup>
                    <NumberFieldDecrement aria-label={"Decrease max runs per day"} />
                    <NumberFieldInput
                      aria-label={"Max runs per day"}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        const input = event.currentTarget;
                        input.blur();
                        input.focus();
                      }}
                    />
                    <NumberFieldIncrement aria-label={"Increase max runs per day"} />
                  </NumberFieldGroup>
                </NumberField>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-foreground">Require verification before shipping</span>
              <Switch
                size="sm"
                aria-label={"Require verification before shipping"}
                checked={policy.requireVerificationBeforeShip}
                disabled={disabled}
                onCheckedChange={(requireVerificationBeforeShip) =>
                  updatePolicy({ requireVerificationBeforeShip })
                }
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Auto-allowed actions</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {policy.autoAllowedClasses.length}
              </span>
            </div>
            {policy.autoAllowedClasses.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                None yet. Use Approve & auto-allow on a Decision Card to trust a class.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5" data-slot="bot-auto-allowed-classes">
                {policy.autoAllowedClasses.map((actionClass) => (
                  <span
                    key={actionClass}
                    className="inline-flex max-w-full items-center gap-1 rounded-sm border border-border bg-secondary/60 py-0.5 ps-2 pe-1 text-xs text-secondary-foreground"
                  >
                    <span className="truncate font-mono text-2xs">{actionClass}</span>
                    {!disabled ? (
                      <Button
                        size="icon-tiny"
                        variant="ghost-muted"
                        aria-label={`Remove ${actionClass} from auto-allowed actions`}
                        onClick={() => removeAutoAllowedClass(actionClass)}
                      >
                        <XIcon />
                      </Button>
                    ) : null}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1 text-xs font-medium text-foreground">
                <LockIcon className="size-3 text-muted-foreground" />
                Protected domains
              </span>
              {!disabled && !addingDomain ? (
                <Button size="micro" variant="ghost-muted" onClick={() => setAddingDomain(true)}>
                  <PlusIcon />
                  Add
                </Button>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              Actions touching these domains always require manual approval.
            </p>
            <div className="flex flex-wrap gap-1.5" data-slot="bot-protected-domains">
              {policy.protectedDomains.map((domain) => {
                const isBaselineProtected = DEFAULT_PROTECTED_DOMAIN_SET.has(
                  domain.trim().toLowerCase(),
                );
                return (
                  <span
                    key={domain}
                    className={`inline-flex max-w-full items-center gap-1 rounded-sm border border-warning/32 bg-warning/8 py-0.5 ps-2 text-xs text-warning-foreground ${isBaselineProtected ? "pe-2" : "pe-1"}`}
                  >
                    {isBaselineProtected ? (
                      <LockIcon className="size-2.5 shrink-0 opacity-75" aria-hidden />
                    ) : null}
                    <span className="truncate font-mono text-2xs">{domain}</span>
                    {!disabled && !isBaselineProtected ? (
                      <Button
                        size="icon-tiny"
                        variant="ghost-muted"
                        aria-label={`Remove ${domain} from protected domains`}
                        onClick={() => removeProtectedDomain(domain)}
                      >
                        <XIcon />
                      </Button>
                    ) : null}
                  </span>
                );
              })}
            </div>
            {addingDomain && !disabled ? (
              <form
                className="flex items-center gap-1.5 pt-0.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  addProtectedDomain();
                }}
              >
                <div className="min-w-0 flex-1">
                  <Input
                    size="compact"
                    autoFocus
                    maxLength={MAX_PROTECTED_DOMAIN_CHARS}
                    aria-label={"Protected domain"}
                    placeholder={"e.g. production, payments"}
                    value={domainDraft}
                    onChange={(event) => setDomainDraft(event.target.value)}
                  />
                </div>
                <Button size="xs" type="submit" disabled={domainDraft.trim().length === 0}>
                  Add
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setDomainDraft("");
                    setAddingDomain(false);
                  }}
                >
                  Cancel
                </Button>
              </form>
            ) : null}
          </div>

          <div className="flex flex-col gap-1.5 border-t border-border pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Triggers</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {`${enabledTriggersCount}/${triggers.length} active`}
              </span>
            </div>
            {triggers.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No scheduled or webhook triggers configured.
              </p>
            ) : (
              <ul className="flex flex-col gap-1.5" data-slot="bot-autonomy-triggers">
                {triggers.map((trigger) => (
                  <li key={trigger.id} className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-foreground">{trigger.name}</span>
                      <span className="truncate text-2xs text-muted-foreground">
                        {describeTrigger(trigger)}
                      </span>
                    </div>
                    <Badge variant={trigger.enabled ? "success" : "secondary"} size="sm">
                      {trigger.enabled ? "On" : "Paused"}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-1.5 border-t border-border pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Workers</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {`${activeWorkers.length} active`}
              </span>
            </div>
            {visibleWorkers.length === 0 ? (
              <p className="text-xs text-muted-foreground">No active workers.</p>
            ) : (
              <ul className="flex flex-col gap-1.5" data-slot="bot-autonomy-workers">
                {visibleWorkers.map((worker) => {
                  const badge = WORKER_STATE_BADGES[worker.state];
                  return (
                    <li
                      key={worker.workerThreadId}
                      className="flex items-start justify-between gap-2 text-xs"
                    >
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-foreground">{worker.purpose}</span>
                        {worker.lastSummary ? (
                          <span className="truncate text-2xs text-muted-foreground">
                            {worker.lastSummary}
                          </span>
                        ) : null}
                      </div>
                      <Badge variant={badge.variant} size="sm">
                        {badge.label}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
