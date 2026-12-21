import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  filterSearchableThreads,
  threadTitleMatchesQuery,
} from "@t3tools/client-runtime/state/thread-search";
import {
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ThreadId,
  type AgentSandboxProfile,
  type DerivedRunOutcome,
  type EnvironmentId,
  type TreeUsageSummary,
  type ProviderGovernanceCapabilities,
} from "@t3tools/contracts";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { controlPlaneEnvironment } from "../../state/controlPlane";
import { useDestinationThreadShells, useProjects } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  cacheHitRatioPercent,
  formatIsoShort,
  formatTokenCount,
  formatUsd,
} from "./ControlPlaneSettings.logic";
import { failureDescription, OpenThread, QueryNotice, RefreshButton } from "./ControlPlaneShared";
import { SettingsSection } from "./settingsLayout";

export function ControlPlaneUsage({
  environmentId,
  active,
}: {
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
}) {
  const gt = useGT();
  const [input, setInput] = useState("");
  const [summary, setSummary] = useState<TreeUsageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canInspect = useAtomValue(controlPlaneEnvironment.treeUsage.permissionAtom(environmentId));
  const runTreeUsage = useAtomCommand(controlPlaneEnvironment.treeUsage);
  const enabled = active && canInspect;
  const projects = useProjects();
  const shells = useDestinationThreadShells(enabled);
  const search = useThreadSearch(enabled ? [environmentId] : [], input, { titlesOnly: true });
  const threads = filterSearchableThreads(shells)
    .filter((thread) => thread.environmentId === environmentId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const matches = threads
    .filter((thread) => threadTitleMatchesQuery(thread.title, input) || thread.id === input.trim())
    .slice(0, 5);
  const lookupId =
    input.trim() && matches.length === 0
      ? ThreadId.make(input.trim())
      : matches.length === 1
        ? matches[0]?.id
        : null;
  const inspect = async (rootThreadId: ThreadId) => {
    setError(null);
    setLoading(true);
    setSummary(null);
    const result = await runTreeUsage({ environmentId, input: { rootThreadId } });
    setLoading(false);
    if (result._tag === "Success") {
      if (result.value.threadCount === 0) setError(gt`Thread not found. Check the ID and machine.`);
      else setSummary(result.value);
    } else if (!isAtomCommandInterrupted(result)) setError(failureDescription(result));
  };
  return (
    <SettingsSection
      id="control-usage"
      title={gt`Thread usage`}
      description={gt`Choose a thread to see tokens and estimated cost, including subagents.`}
    >
      {canInspect ? (
        <form
          className="flex flex-wrap gap-2 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (lookupId && !loading && !search.isPending) void inspect(lookupId);
          }}
        >
          <div className="min-w-0 flex-1 basis-48">
            <Input
              size="sm"
              disabled={loading}
              value={input}
              placeholder={gt`Search by title or paste a root thread ID`}
              aria-label={gt`Thread title or ID`}
              onChange={(event) => {
                setInput(event.target.value);
                setError(null);
                setSummary(null);
              }}
            />
          </div>
          <Button
            size="sm"
            type="submit"
            variant="outline"
            disabled={loading || !input.trim() || !lookupId || search.isPending}
          >
            {!matches.length && input.trim() ? <T>Look up ID</T> : <T>View usage</T>}
          </Button>
        </form>
      ) : (
        <p className="p-4 text-sm text-muted-foreground">
          <T>You do not have permission to view usage.</T>
        </p>
      )}
      {loading || search.isPending ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="p-4 text-sm text-error">
          {error}
        </p>
      ) : null}
      {summary && canInspect ? (
        <UsageBreakdown
          environmentId={environmentId}
          summary={summary}
          title={
            threads.find((thread) => thread.id === summary.rootThreadId)?.title ??
            summary.rootThreadId
          }
        />
      ) : null}
      {canInspect && !loading && !(summary && !matches.length) && !error ? (
        <div className="space-y-1 p-3">
          <h3 className="px-1 pb-1 text-xs font-medium text-muted-foreground">
            {input.trim() ? gt`Matching threads` : gt`Recent threads`}
          </h3>
          {search.failed ? (
            <p className="p-1 text-sm text-muted-foreground">
              <T>Search is incomplete. You can still enter a thread ID.</T>
            </p>
          ) : null}
          {matches.length === 0 && !search.isPending && !search.failed ? (
            <p className="p-1 text-sm text-muted-foreground">
              <T>No matching threads</T>
            </p>
          ) : null}
          {matches.map((thread) => (
            <button
              key={thread.id}
              type="button"
              className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md px-2 py-2 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => void inspect(thread.id)}
            >
              <span className="min-w-0 flex-1 basis-52 truncate font-medium">
                {thread.title || gt`Untitled thread`}
              </span>
              <span className="max-w-full truncate text-xs text-muted-foreground">
                {
                  projects.find(
                    (project) =>
                      project.environmentId === environmentId && project.id === thread.projectId,
                  )?.title
                }{" "}
                · {formatIsoShort(thread.updatedAt)}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </SettingsSection>
  );
}

const OUTCOME_LABELS: Record<DerivedRunOutcome, string> = {
  completed: msg("Completed"),
  usage_limit: msg("Usage limit"),
  provider_error: msg("Provider error"),
  transport_error: msg("Connection error"),
  restart_interrupted: msg("Interrupted by a restart"),
  never_started_cancelled: msg("Cancelled before starting"),
  user_interrupted: msg("Stopped"),
  user_cancelled: msg("Cancelled"),
  in_progress: msg("In progress"),
};

const SANDBOX_LABELS: Record<AgentSandboxProfile, string> = {
  "workspace-isolated": msg("Workspace only"),
  "workspace-network": msg("Workspace and network"),
  "host-full": msg("Full computer access"),
};

function UsageBreakdown({
  environmentId,
  summary,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly summary: TreeUsageSummary;
  readonly title: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const { totals } = summary;
  const gaps = (totals.partialTurns ?? 0) + (totals.unmeteredTurns ?? 0) > 0;
  const noData = totals.totalTokens === 0 && !totals.completeTurns;
  const tokens = (value: number) => (noData ? gt`Unavailable` : formatTokenCount(value));
  const values = [
    [gt`Total tokens`, tokens(totals.totalTokens)],
    [
      gt`Estimated cost`,
      (gaps || noData) && !totals.estimatedCostUsd
        ? gt`Unavailable`
        : formatUsd(totals.estimatedCostUsd),
    ],
    [gt`Uncached input`, tokens(totals.uncachedInputTokens)],
    [
      gt`Cached input`,
      noData
        ? gt`Unavailable`
        : `${tokens(totals.cachedInputTokens)} (${cacheHitRatioPercent(totals)}%)`,
    ],
    [gt`Cache creation`, tokens(totals.cacheCreationTokens)],
    [
      gt`Output / Reasoning`,
      noData
        ? gt`Unavailable`
        : `${tokens(totals.outputTokens)} / ${tokens(totals.reasoningTokens)}`,
    ],
  ];
  return (
    <div className="space-y-3 p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-44 wrap-anywhere">
          <h3 className="font-medium">
            <span role="status">{title}</span>
          </h3>
          <p className="text-xs text-muted-foreground">
            {gt`${plural(
              { count: summary.threadCount },
              {
                one: part`${{ count: summary.threadCount }} thread`,
                other: part`${{ count: summary.threadCount }} threads`,
              },
            )}`}
            {" · "}
            {gt`${plural(
              { count: summary.subagentCount },
              {
                one: part`${{ count: summary.subagentCount }} subagent`,
                other: part`${{ count: summary.subagentCount }} subagents`,
              },
            )}`}
          </p>
        </div>
        <OpenThread environmentId={environmentId} threadId={summary.rootThreadId} />
      </div>
      {gaps || noData ? (
        <p className="text-muted-foreground">
          <T>Some turns have missing or incomplete usage data.</T>
        </p>
      ) : null}
      {!noData || totals.estimatedCostUsd > 0 ? (
        <dl className="grid gap-x-6 gap-y-2 @min-[26rem]:grid-cols-2">
          {values.map(([label, value]) => (
            <div key={label} className="flex flex-wrap items-baseline justify-between gap-1">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {Object.entries(summary.outcomes).map(([name, count]) => (
          <Badge variant="secondary" size="sm" key={name}>
            {m(OUTCOME_LABELS[name as DerivedRunOutcome] ?? name)} · {count}
          </Badge>
        ))}
      </div>
    </div>
  );
}

function capabilityBadgeVariant(level: ProviderGovernanceCapabilities["nativeSandbox"]) {
  if (level === "supported") return "success" as const;
  if (level === "partial") return "warning" as const;
  return "outline" as const;
}

export function ControlPlaneAgents({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    controlPlaneEnvironment.agentProfiles({ environmentId, input: {} }),
  );
  const levels = { supported: gt`Supported`, partial: gt`Partial`, unsupported: gt`Unsupported` };
  const providers = Object.entries(query.data?.providerGovernance ?? {});
  return (
    <div className="space-y-6">
      <SettingsSection
        id="control-agents"
        title={gt`Agent profiles`}
        headerAction={<RefreshButton onClick={query.refresh} pending={query.isPending} />}
      >
        <QueryNotice query={query} label={gt`Agent profiles`} />
        {query.data?.profiles.length === 0 && !query.isPending ? (
          <p className="p-4 text-sm text-muted-foreground">
            <T>No agent profiles</T>
          </p>
        ) : null}
        {query.data?.profiles.map((profile) => (
          <details key={profile.id} className="p-4 text-sm wrap-anywhere">
            <summary className="cursor-pointer">
              <span className="font-medium">{profile.name}</span>{" "}
              <span className="text-muted-foreground">@{profile.handle}</span>{" "}
              {profile.builtIn ? (
                <Badge variant="secondary" size="sm">
                  <T>Built-in</T>
                </Badge>
              ) : null}
              <span className="mt-1 block text-xs text-muted-foreground">
                {[
                  profile.providerTarget.type === "pool"
                    ? (PROVIDER_DISPLAY_NAMES[profile.providerTarget.provider] ??
                      profile.providerTarget.provider)
                    : profile.providerTarget.providerInstanceId,
                  profile.model,
                  profile.maxRuntimeMode
                    ? messages(runtimeModeConfig[profile.maxRuntimeMode].label)
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </summary>
            <dl className="mt-3 space-y-2">
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted-foreground">
                  <T>Sandbox</T>
                </dt>
                <dd>
                  {profile.sandboxProfile
                    ? messages(SANDBOX_LABELS[profile.sandboxProfile])
                    : gt`Default`}
                </dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted-foreground">
                  <T>Tool groups</T>
                </dt>
                <dd>
                  {profile.mcpToolGroups === undefined
                    ? gt`Default`
                    : profile.mcpToolGroups.join(", ") || gt`None`}
                </dd>
              </div>
            </dl>
          </details>
        ))}
      </SettingsSection>
      {query.data ? (
        <SettingsSection title={gt`Provider capabilities`}>
          {providers.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              <T>Unavailable</T>
            </p>
          ) : null}
          {providers.map(([driver, caps]) => (
            <details key={driver} className="p-4 text-sm wrap-anywhere">
              <summary className="cursor-pointer font-medium">
                {PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(driver)] ?? driver}
              </summary>
              <dl className="mt-3 space-y-2">
                {(
                  [
                    [gt`Sandbox`, caps.nativeSandbox],
                    [gt`Network isolation`, caps.networkIsolation],
                    [gt`Subagent limits`, caps.nativeSubagentBounds],
                  ] as const
                ).map(([label, level]) => (
                  <div key={label} className="flex flex-wrap items-center justify-between gap-2">
                    <dt>{label}</dt>
                    <dd>
                      <Badge size="sm" variant={capabilityBadgeVariant(level)}>
                        {levels[level]}
                      </Badge>
                    </dd>
                  </div>
                ))}
              </dl>
              {caps.notes ? <p className="mt-3 text-muted-foreground">{caps.notes}</p> : null}
            </details>
          ))}
        </SettingsSection>
      ) : null}
    </div>
  );
}
