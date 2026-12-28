import type { Bot, BotAuditEntry, BotKillSwitchResult } from "@t3tools/contracts/bots";
import { T, msg, type Msg, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  MinusIcon,
  OctagonXIcon,
} from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import {
  botKillSwitchNeedsRetry,
  botKillSwitchRows,
  latestBotGateStatus,
  type BotGateStatus,
  type BotKillSwitchRow,
} from "./botGuardrails.logic";

/** A bot's `bot_audit` page as the hub has it; `unavailable` until the server serves the log. */
export type BotAuditFeed =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | {
      readonly status: "ready";
      readonly entries: ReadonlyArray<BotAuditEntry>;
      readonly hasMore: boolean;
    };

/** Runs the kill switch; resolves to the result or an error message. */
export type BotKillSwitchRun = (
  drill: boolean,
  reason: string,
) => Promise<BotKillSwitchResult | string>;

const AUDIT_KIND_LABELS: Record<string, string | Msg> = {
  wake: msg({ context: "bot audit kind" })`Woke`,
  tool: msg({ context: "bot audit kind" })`Tool`,
  approval: msg({ context: "bot audit kind" })`Approval`,
  admin: msg({ context: "bot audit kind" })`Settings`,
  reply: msg({ context: "bot audit kind" })`Reply`,
  gateway: msg({ context: "bot audit kind" })`Gateway`,
  kill_switch: msg({ context: "bot audit kind" })`Kill switch`,
  gate: msg({ context: "bot audit kind" })`Decision engine check`,
  config: msg({ context: "bot audit kind" })`Changed The Hub`,
};

const SYSTEM_LABELS: Record<string, string | Msg> = {
  worker: msg({ context: "kill switch system" })`Bot`,
  routines: msg({ context: "kill switch system" })`Routines`,
  slack: msg({ context: "kill switch system" })`Slack`,
  trusphereClient: msg({ context: "kill switch system" })`TruSphere`,
  lendingAndGrants: msg({ context: "kill switch system" })`Lent keys and grants`,
  externalKeys: msg({ context: "kill switch system" })`External keys`,
  gcpComputer: msg({ context: "kill switch system" })`Bot computer`,
  activeCodingRuns: msg({ context: "kill switch system" })`Coding runs`,
};

function GateStatusRow({ status }: { readonly status: BotGateStatus }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const when = formatDateTimeTimestamp(status.at, timestampFormat);
  const scores =
    status.engage !== null && status.threshold !== null
      ? gt`Engage ${{ engage: status.engage.toFixed(2) }}, wakes at ${{ threshold: status.threshold.toFixed(2) }}`
      : null;
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          <T>Last proactive check</T>
          <Badge variant={status.decision === "wake" ? "default" : "outline"}>
            {status.decision === "wake" ? <T>Woke</T> : <T>Skipped</T>}
          </Badge>
        </span>
      }
      description={
        <span className="block space-y-0.5">
          <span className="block">
            {status.basis === "kev" ? (
              status.decision === "wake" ? (
                <T>The decision engine saw something worth a look.</T>
              ) : (
                <T>The decision engine saw nothing that needed the bot.</T>
              )
            ) : status.basis === "unconfigured" ? (
              <T>The decision engine isn't set up, so the bot wakes on every check.</T>
            ) : (
              <T>The decision engine couldn't decide, so the bot woke anyway.</T>
            )}
          </span>
          <span className="block">
            {[when, scores, status.reason === "" ? null : status.reason]
              .filter((part) => part !== null)
              .join(" · ")}
          </span>
        </span>
      }
    />
  );
}

function KillSwitchRows({ rows }: { readonly rows: ReadonlyArray<BotKillSwitchRow> }) {
  const messages = useMessages();
  return (
    <ul className="space-y-1.5 text-sm">
      {rows.map((row) => {
        const label = SYSTEM_LABELS[row.system];
        return (
          <li key={row.system} className="flex items-start gap-2">
            {row.status === "confirmed" ? (
              <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-success-foreground" />
            ) : row.status === "failed" ? (
              <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
            ) : row.status === "pending" ? (
              <CircleDashedIcon
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              />
            ) : (
              <MinusIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0">
              <span className="text-foreground">{label ? messages(label) : row.system}</span>
              <span className="text-muted-foreground">
                {" · "}
                {row.status === "confirmed" ? (
                  <T>done</T>
                ) : row.status === "failed" ? (
                  <T>failed</T>
                ) : row.status === "pending" ? (
                  <T>in progress</T>
                ) : (
                  <T>not used</T>
                )}
              </span>
              {row.detail ? (
                <span className="block text-xs text-muted-foreground">{row.detail}</span>
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function KillSwitchSection({
  bot,
  canOperate,
  run,
}: {
  readonly bot: Bot;
  readonly canOperate: boolean;
  readonly run: BotKillSwitchRun;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [drill, setDrill] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BotKillSwitchResult | null>(null);
  const rows = result === null ? [] : botKillSwitchRows(result);

  const execute = async (asDrill: boolean) => {
    if (reason.trim() === "") return;
    setBusy(true);
    setError(null);
    const outcome = await run(asDrill, reason.trim());
    setBusy(false);
    if (typeof outcome === "string") {
      setError(outcome);
      return;
    }
    setResult(outcome);
    setOpen(false);
  };

  return (
    <SettingsSection
      title={gt`Kill switch`}
      description={gt`Stops this bot everywhere at once: turns it off, pauses its routines and disconnects Slack and TruSphere. Turning it back on is one switch; Slack needs reconnecting.`}
    >
      <div className="space-y-3 px-3 py-3.5 sm:px-4">
        <Button
          size="sm"
          variant="destructive"
          disabled={!canOperate || busy}
          onClick={() => {
            setDrill(false);
            setOpen(true);
          }}
        >
          <OctagonXIcon aria-hidden className="size-4" />
          <T>Stop this bot everywhere</T>
        </Button>
        {result !== null ? (
          <div className="space-y-2 rounded-lg border border-border/70 px-3 py-2.5" role="status">
            <p className="text-sm font-medium text-foreground">
              {result.drill ? <T>Drill finished</T> : <T>Kill switch ran</T>}
            </p>
            <KillSwitchRows rows={rows} />
            {botKillSwitchNeedsRetry(rows) ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !canOperate}
                onClick={() => void execute(result.drill)}
              >
                <T>Retry cleanup</T>
              </Button>
            ) : null}
          </div>
        ) : null}
        {error && !open ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Stop ${{ name: bot.name }} everywhere?`}</AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                New work is refused first, then each system is cleaned up. You'll see what finished
                and can retry anything that didn't.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3 px-6 pb-2">
            <div className="space-y-1.5">
              <label htmlFor="bot-kill-reason" className="text-sm font-medium text-foreground">
                <T>Reason</T>
              </label>
              <Input
                id="bot-kill-reason"
                value={reason}
                maxLength={500}
                onChange={(event) => setReason(event.currentTarget.value)}
              />
            </div>
            <label className="flex cursor-pointer items-start gap-2.5 text-sm">
              <Checkbox
                checked={drill}
                onCheckedChange={(checked) => setDrill(Boolean(checked))}
                className="mt-0.5"
              />
              <span>
                <T>
                  Practice run: everything reversible runs for real, Slack is only checked, and the
                  audit log records it as a drill.
                </T>
              </span>
            </label>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={busy} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy || reason.trim() === ""}
              onClick={() => void execute(drill)}
            >
              {drill ? <T>Run drill</T> : <T>Stop everywhere</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}

function AuditRow({ entry }: { readonly entry: BotAuditEntry }) {
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const label = AUDIT_KIND_LABELS[entry.kind];
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-3 py-2 text-xs sm:px-4">
      <Badge variant="outline" className="self-start">
        {label ? messages(label) : entry.kind}
      </Badge>
      <div className="min-w-0">
        <p className="truncate text-foreground">
          <code>{entry.subject}</code> · {entry.outcome}
        </p>
        <p className="truncate text-muted-foreground">
          {[formatDateTimeTimestamp(entry.at, timestampFormat), entry.asker, entry.channel]
            .filter((part) => part !== null)
            .join(" · ")}
        </p>
      </div>
    </li>
  );
}

/** Bot Hub's Safety tab: the decision engine gate, the kill switch, the audit log and memory boundaries. */
export function BotSafetyPanel({
  bot,
  canOperate,
  audit,
  killSwitch,
}: {
  readonly bot: Bot;
  readonly canOperate: boolean;
  readonly audit: BotAuditFeed;
  readonly killSwitch: BotKillSwitchRun;
}) {
  const gt = useGT();
  const gate = audit.status === "ready" ? latestBotGateStatus(audit.entries) : null;
  return (
    <div className="grid gap-8">
      <SettingsSection
        title={gt`Proactive checks`}
        description={gt`The decision engine decides whether each scheduled check is worth waking the bot for. If it can't answer, the bot wakes anyway.`}
      >
        {gate !== null ? (
          <GateStatusRow status={gate} />
        ) : (
          <SettingsRow
            title={<T>Last proactive check</T>}
            description={
              audit.status === "ready" ? (
                <T>No check recorded yet.</T>
              ) : audit.status === "loading" ? (
                <Skeleton className="h-3 w-40" />
              ) : (
                <T>Couldn't load the activity log.</T>
              )
            }
          />
        )}
      </SettingsSection>

      <KillSwitchSection bot={bot} canOperate={canOperate} run={killSwitch} />

      <SettingsSection
        title={gt`Memory`}
        description={gt`Each person who talks to this bot gets a memory of their own. Only you, from The Hub, can change the notes every conversation shares.`}
      >
        <SettingsRow
          title={<T>Shared notes</T>}
          description={
            bot.brainPath !== undefined ? (
              <T>
                AGENTS.md and MEMORY.md in the brain folder. Others can read them, not edit them.
              </T>
            ) : (
              <T>This bot works in a project folder, so there's no separate memory per person.</T>
            )
          }
        />
      </SettingsSection>

      <SettingsSection
        title={gt`Activity log`}
        description={gt`What the bot did and for whom. It holds no message text.`}
      >
        {audit.status === "ready" ? (
          audit.entries.length === 0 ? (
            <p className="px-3 py-3.5 text-xs text-muted-foreground sm:px-4">
              <T>Nothing yet.</T>
            </p>
          ) : (
            <>
              <ul className="divide-y divide-border/60">
                {audit.entries.map((entry) => (
                  <AuditRow key={entry.id} entry={entry} />
                ))}
              </ul>
              {audit.hasMore ? (
                <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
                  {gt`Showing the newest ${{ count: audit.entries.length }} entries.`}
                </p>
              ) : null}
            </>
          )
        ) : audit.status === "loading" ? (
          <div className="space-y-2 px-3 py-3.5 sm:px-4">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : (
          <p role="alert" className="px-3 py-3.5 text-sm text-destructive sm:px-4">
            {audit.message}
          </p>
        )}
      </SettingsSection>
    </div>
  );
}
