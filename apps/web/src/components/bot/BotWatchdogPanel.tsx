import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  effectiveBotName,
  type BotWatchdogHealthStatus,
  type BotWatchdogTargetKind,
  type BotWatchdogTargetSnapshot,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { ArrowLeftIcon, ChevronDownIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  countOpenCircuits,
  countWatchdogAttention,
  formatRecoveryCount,
  rankWatchdogTargets,
  watchdogTone,
  withBotTarget,
} from "./botSuperAgent.logic";
import { BOT_TOPBAR_WRAP_CLASS } from "./botTopbar";

const HEALTH_LABELS: Readonly<Record<BotWatchdogHealthStatus, string | Msg>> = {
  healthy: msg`Healthy`,
  awaiting_input: msg`Awaiting input`,
  degraded: msg`Degraded`,
  stalled: msg`Stalled`,
  awaiting_confirmation: msg`Needs confirmation`,
  circuit_open: msg`Auto-retry paused`,
  muted: msg({ context: "watchdog target muted state" })`Muted`,
};

const TARGET_KIND_LABELS: Readonly<Record<BotWatchdogTargetKind, string | Msg>> = {
  bot_router: msg`Router`,
  supervision_lane: msg`Supervision lane`,
  supervised_thread: msg`Thread`,
};

const TIER2_STATUS_LABELS: Readonly<Record<string, string | Msg>> = {
  disabled: msg`Disabled`,
  idle: msg`Idle`,
  healthy: msg`Healthy`,
  progressing: msg`Progressing`,
  stagnant: msg`Stagnant`,
  skipped: msg`Skipped`,
  error: msg`Error`,
};

const LOG_ACTION_LABELS: Readonly<Record<string, string | Msg>> = {
  probe: msg`Probe`,
  auto_resume: msg`Auto resume`,
  escalate_confirmation: msg`Needs confirmation`,
  circuit_open: msg`Auto-retry paused`,
  circuit_reset: msg`Auto-retry resumed`,
  manual_recover: msg`Manual recovery`,
  mute: msg`Muted`,
  unmute: msg`Unmuted`,
  pre_compaction_flush: msg`Pre-compaction flush`,
  self_heal: msg`Self-heal`,
  alert: msg`Alert`,
  tier2_stagnant: msg`Semantic stagnation`,
};

const FAULT_KIND_LABELS: Readonly<Record<string, string | Msg>> = {
  restart_orphan: msg`Restart orphan`,
  silent_stall: msg`Silent stall`,
  queue_stuck: msg`Queue stuck`,
  zombie_subagent: msg`Zombie subagent`,
  bot_self_unhealthy: msg`Bot self unhealthy`,
  repeated_failure: msg`Repeated failure`,
};

const TONE_DOT: Readonly<Record<ReturnType<typeof watchdogTone>, string>> = {
  healthy: "bg-muted-foreground/50",
  muted: "bg-muted-foreground/30",
  attention: "bg-warning-foreground",
  danger: "bg-destructive",
};

function StatusDot({ tone }: { readonly tone: ReturnType<typeof watchdogTone> }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-1.5 shrink-0 rounded-full", TONE_DOT[tone])}
    />
  );
}

export function BotWatchdogPanel({
  environmentId,
  onBack,
  onMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly onBack?: () => void;
  readonly onMutated?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const serverSettings = useServerConfigs().get(environmentId)?.settings;
  const botName = effectiveBotName(serverSettings?.botName);
  const snapshotQuery = useEnvironmentQuery(
    serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }),
  );
  const canAct = useAtomValue(serverEnvironment.botWatchdogAction.permissionAtom(environmentId));
  const runAction = useAtomCommand(serverEnvironment.botWatchdogAction, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false);

  const snapshot = snapshotQuery.data;
  const loading = snapshot === null && snapshotQuery.isPending;
  const errorWithoutData = snapshot === null && snapshotQuery.error !== null;
  const targets = snapshot === null ? [] : rankWatchdogTargets(snapshot.targets);
  const botTarget = snapshot?.botTarget ?? null;
  const allTargets = withBotTarget(botTarget, targets);
  const attentionCount = countWatchdogAttention(allTargets);
  const openCircuits = countOpenCircuits(allTargets);
  const hasDanger =
    openCircuits > 0 || allTargets.some((target) => watchdogTone(target.healthStatus) === "danger");
  const tier2Enabled =
    snapshot?.tier2Enabled ?? serverSettings?.botWatchdogSemanticInspection === true;

  const perform = async (
    target: BotWatchdogTargetSnapshot,
    action: "recover_now" | "reset_circuit" | "mute" | "unmute",
    force = false,
  ) => {
    if (!canAct || busyId !== null) return;
    const key = `${target.threadId}:${action}`;
    setBusyId(key);
    const result = await runAction({
      environmentId,
      input: {
        threadId: target.threadId,
        action,
        ...(force ? { force: true } : {}),
        ...(action === "mute" ? { durationMinutes: 60 } : {}),
      },
    });
    setBusyId(null);
    setConfirmingId(null);
    if (result._tag === "Success") {
      snapshotQuery.refresh();
      onMutated?.();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Watchdog action failed`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const renderActions = (target: BotWatchdogTargetSnapshot) => {
    if (!canAct) return null;
    const awaitingConfirmation = target.healthStatus === "awaiting_confirmation";
    const recovering = busyId === `${target.threadId}:recover_now`;
    const resetting = busyId === `${target.threadId}:reset_circuit`;
    const muting = busyId === `${target.threadId}:mute`;
    const unmuting = busyId === `${target.threadId}:unmute`;
    const muted = target.mutedUntil !== null;
    const confirming = confirmingId === String(target.threadId);
    return (
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
        {muted ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={busyId !== null}
            onClick={() => void perform(target, "unmute")}
          >
            {unmuting ? <Spinner size="xs" /> : null}
            {gt`Unmute`}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="ghost"
            disabled={busyId !== null}
            onClick={() => void perform(target, "mute")}
          >
            {muting ? <Spinner size="xs" /> : null}
            {gt`Mute 1h`}
          </Button>
        )}
        {target.circuitState === "open" ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={busyId !== null}
            onClick={() => void perform(target, "reset_circuit")}
          >
            {resetting ? <Spinner size="xs" /> : null}
            {gt`Resume & retry`}
          </Button>
        ) : null}
        {awaitingConfirmation && !confirming ? (
          <Button
            size="xs"
            variant="warning-outline"
            disabled={busyId !== null}
            onClick={() => setConfirmingId(String(target.threadId))}
          >
            {gt`Confirm recovery`}
          </Button>
        ) : (
          <Button
            size="xs"
            variant={awaitingConfirmation ? "warning-outline" : "outline"}
            disabled={busyId !== null}
            aria-label={awaitingConfirmation ? gt`Force recovery now` : gt`Recover this target now`}
            onClick={() => void perform(target, "recover_now", confirming)}
          >
            {recovering ? <Spinner size="xs" /> : null}
            {confirming ? gt`Force recovery` : gt`Recover now`}
          </Button>
        )}
        {confirming ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={busyId !== null}
            onClick={() => setConfirmingId(null)}
          >
            {gt`Cancel`}
          </Button>
        ) : null}
      </div>
    );
  };

  const renderRow = (target: BotWatchdogTargetSnapshot) => {
    const tone = watchdogTone(target.healthStatus);
    const nextRetry =
      target.nextRetryAt === null
        ? null
        : formatDateTimeTimestamp(target.nextRetryAt, timestampFormat);
    const mutedUntil =
      target.mutedUntil === null
        ? null
        : formatDateTimeTimestamp(target.mutedUntil, timestampFormat);
    return (
      <li
        key={`${target.targetKind}:${target.threadId}`}
        className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 py-2.5"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <StatusDot tone={tone} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <span data-privacy="title" className="min-w-0 truncate text-sm font-medium">
                {target.title}
              </span>
              <span className="shrink-0 text-2xs text-muted-foreground">
                {m(TARGET_KIND_LABELS[target.targetKind])}
              </span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
              <span>{m(HEALTH_LABELS[target.healthStatus])}</span>
              <span className="tabular-nums">
                {gt`Recovery ${{ count: formatRecoveryCount(target.recoveryCount, target.maxRecoveryAttempts) }}`}
              </span>
              <span>
                {target.circuitState === "open" ? gt`Auto-retry paused` : gt`Auto-retry active`}
              </span>
              {target.tier2Status !== undefined && target.tier2Status !== "disabled" ? (
                <span>
                  {gt`Tier-2`} {m(TIER2_STATUS_LABELS[target.tier2Status] ?? target.tier2Status)}
                </span>
              ) : null}
              {nextRetry !== null ? <span>{gt`Retry ${{ time: nextRetry }}`}</span> : null}
              {mutedUntil !== null ? <span>{gt`Muted until ${{ time: mutedUntil }}`}</span> : null}
              {target.lastErrorSummary !== null ? (
                <span data-privacy="title" className="min-w-0 max-w-full break-words">
                  {target.lastErrorSummary}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        {renderActions(target)}
      </li>
    );
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className={cn(BOT_TOPBAR_WRAP_CLASS, "gap-x-4 gap-y-2 border-b border-border/60 py-2")}>
        {onBack !== undefined ? (
          <Button size="xs" variant="ghost" onClick={onBack}>
            <ArrowLeftIcon aria-hidden strokeWidth={1.5} />
            {gt`Back`}
          </Button>
        ) : null}
        <div className="flex items-center gap-2 text-sm">
          <StatusDot tone={hasDanger ? "danger" : attentionCount > 0 ? "attention" : "healthy"} />
          <span className="font-medium">{gt`Watchdog`}</span>
          <span className="tabular-nums text-muted-foreground">
            {attentionCount === 1
              ? gt`1 needs attention`
              : gt`${{ count: attentionCount }} need attention`}
          </span>
          {openCircuits > 0 ? (
            <span className="tabular-nums text-destructive-foreground">
              {openCircuits === 1
                ? gt`1 auto-retry paused`
                : gt`${{ count: openCircuits }} auto-retry paused`}
            </span>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={diagnosticsExpanded}
          onClick={() => setDiagnosticsExpanded((value) => !value)}
        >
          <ChevronDownIcon
            aria-hidden
            strokeWidth={1.5}
            className={cn(
              "size-3.5 shrink-0 transition-transform",
              !diagnosticsExpanded && "-rotate-90",
            )}
          />
          {gt`Diagnostics`}
        </Button>
        <Link
          to="/settings/bot"
          className="text-2xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {gt`${{ name: botName }} settings`}
        </Link>
        <div className="ml-auto">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Refresh watchdog`}
            disabled={snapshotQuery.isPending}
            onClick={() => snapshotQuery.refresh()}
          >
            {snapshotQuery.isPending ? (
              <Spinner size="xs" />
            ) : (
              <RefreshCwIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
            )}
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6">
        {diagnosticsExpanded ? (
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-2xs text-muted-foreground">
            <span>
              {gt`Tier-1 probes every ${{ seconds: snapshot?.tier1IntervalSeconds ?? 45 }}s`}
            </span>
            <span>{tier2Enabled ? gt`Tier-2 on` : gt`Tier-2 off`}</span>
          </div>
        ) : null}
        {snapshotQuery.error !== null && !loading ? (
          <div
            role="alert"
            className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm"
          >
            <p className="min-w-0 text-destructive-foreground">{snapshotQuery.error}</p>
            {snapshot === null ? (
              <Button size="xs" variant="outline" onClick={() => snapshotQuery.refresh()}>
                {gt`Retry`}
              </Button>
            ) : null}
          </div>
        ) : null}

        <div>
          {botTarget !== null ? (
            <ul className="divide-y divide-border/60">
              <li className="pt-2 pb-0.5 text-2xs font-medium text-muted-foreground">
                {gt`${{ name: botName }} self-check`}
              </li>
              {renderRow(botTarget)}
            </ul>
          ) : null}
          <ul className="divide-y divide-border/60">
            <li className="pt-3 pb-0.5 text-2xs font-medium text-muted-foreground">
              {gt`Supervised targets`}
            </li>
            {loading ? (
              <li className="flex items-center gap-1.5 py-2 text-sm text-muted-foreground">
                <Spinner size="xs" />
                {gt`Loading watchdog…`}
              </li>
            ) : targets.length === 0 ? (
              errorWithoutData ? null : (
                <li className="py-2 text-sm text-muted-foreground">{gt`No supervised threads yet.`}</li>
              )
            ) : (
              targets.map(renderRow)
            )}
          </ul>
        </div>

        <div className="mt-4 border-t border-border/60 pt-2">
          <button
            type="button"
            aria-expanded={logsExpanded}
            onClick={() => setLogsExpanded((value) => !value)}
            className="flex w-full cursor-pointer items-center gap-1.5 rounded-md py-1.5 text-left text-2xs font-medium text-muted-foreground hover:text-foreground"
          >
            <ChevronDownIcon
              aria-hidden
              strokeWidth={1.5}
              className={cn("size-3.5 transition-transform", !logsExpanded && "-rotate-90")}
            />
            {gt`Recent watchdog actions`}
            <span className="tabular-nums">{snapshot?.logs.length ?? 0}</span>
          </button>
          {logsExpanded ? (
            <ul className="divide-y divide-border/60">
              {[...(snapshot?.logs ?? [])]
                .reverse()
                .slice(0, 40)
                .map((log) => (
                  <li
                    key={log.id}
                    className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 py-1.5"
                  >
                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                      {formatDateTimeTimestamp(log.at, timestampFormat)}
                    </span>
                    <span className="text-2xs font-medium">
                      {m(LOG_ACTION_LABELS[log.action] ?? log.action)}
                    </span>
                    {log.faultKind !== null ? (
                      <span className="text-2xs text-muted-foreground">
                        {m(FAULT_KIND_LABELS[log.faultKind] ?? log.faultKind)}
                      </span>
                    ) : null}
                    {diagnosticsExpanded && log.fingerprint !== null ? (
                      <span className="max-w-full break-all font-mono text-2xs text-muted-foreground">
                        {log.fingerprint}
                      </span>
                    ) : null}
                    <span
                      data-privacy="title"
                      className="min-w-0 max-w-full flex-1 break-words text-2xs"
                    >
                      {log.message}
                    </span>
                  </li>
                ))}
            </ul>
          ) : null}
        </div>
      </div>
    </div>
  );
}
