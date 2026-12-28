import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotRoutinesOverview, RoutineHealth } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { botsEnvironment } from "~/state/bots";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { routinePauseText, spendText } from "./comms.logic";

const HEALTH_LABELS = {
  ok: msg({ context: "routine health" })`OK`,
  degraded: msg({ context: "routine health" })`Degraded`,
  failing: msg({ context: "routine health" })`Failing`,
  auth_failed: msg({
    context: "routine health: a connector refused the bot's credentials",
  })`Sign-in failed`,
} as const satisfies Record<RoutineHealth, unknown>;

const HEALTH_VARIANTS = {
  ok: "success",
  degraded: "warning",
  failing: "error",
  auth_failed: "error",
} as const satisfies Record<RoutineHealth, string>;

function HealthBadge({ health }: { readonly health: RoutineHealth }) {
  const m = useMessages();
  return <Badge variant={HEALTH_VARIANTS[health]}>{m(HEALTH_LABELS[health])}</Badge>;
}

/** Bots → Org team bots → Routines: each bot's routines, today's spend, health, pauses and limits. */
export function BotRoutinesSection() {
  const { environment } = useSettingsScope();
  const environmentId =
    environment?.connection.phase === "connected" ? environment.environmentId : null;
  if (environmentId === null) return null;
  return <BotRoutinesBody key={environmentId} environmentId={environmentId} />;
}

function BotRoutinesBody({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const bots = useEnvironmentQuery(botsEnvironment.list({ environmentId, input: {} }));
  const list = bots.data?.bots ?? [];
  return (
    <SettingsSection
      id="comms-bot-routines"
      title={gt`Routines`}
      description={gt`Scheduled tasks your bots own, what they spent today and why any are paused. Costs are estimates from the tokens providers report.`}
    >
      {list.length === 0 && bots.data !== null ? <SettingsRow title={gt`No bots yet`} /> : null}
      {list.map((bot) => (
        <BotRoutinesCard key={bot.id} environmentId={environmentId} bot={bot} />
      ))}
    </SettingsSection>
  );
}

function BotRoutinesCard({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const m = useMessages();
  const overview = useEnvironmentQuery(
    botsEnvironment.routines({ environmentId, input: { botId: bot.id } }),
  );
  const [open, setOpen] = useState(false);
  const data = overview.data;
  return (
    <div className="border-t border-border/60 first:border-t-0">
      <SettingsRow
        title={
          <span className="flex items-center gap-2">
            <span>{bot.name}</span>
            {data ? <HealthBadge health={data.health} /> : null}
          </span>
        }
        description={
          data === null
            ? (overview.error ?? undefined)
            : [
                spendText(data.spentTodayUsd, data.limits.dailyBudgetUsd, m),
                gt`${{ count: data.routines.length }} of ${{ cap: data.routineCap }} routines`,
                data.pause === null ? null : routinePauseText(data.pause, m),
              ]
                .filter((part) => part !== null)
                .join(" · ")
        }
        control={
          <Button size="xs" variant="ghost" onClick={() => setOpen((value) => !value)}>
            {open ? <T>Hide</T> : <T>Details</T>}
          </Button>
        }
      />
      {open && data ? <BotRoutinesDetails environmentId={environmentId} overview={data} /> : null}
    </div>
  );
}

const parseUsd = (text: string): number | null | undefined => {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed.replace(/^\$/, ""));
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

const usdDraft = (value: number | null) => (value === null ? "" : String(value));

function BotRoutinesDetails({
  environmentId,
  overview,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: BotRoutinesOverview;
}) {
  const gt = useGT();
  const m = useMessages();
  const canOperate = useAtomValue(botsEnvironment.setRoutineLimits.permissionAtom(environmentId));
  const canAdmin = useAtomValue(botsEnvironment.setRoutineCap.permissionAtom(environmentId));
  const setLimits = useAtomCommand(botsEnvironment.setRoutineLimits, {
    label: "set bot routine limits",
    reportFailure: false,
  });
  const setCap = useAtomCommand(botsEnvironment.setRoutineCap, {
    label: "set bot routine cap",
    reportFailure: false,
  });
  const [draft, setDraft] = useState(() => ({
    daily: usdDraft(overview.limits.dailyBudgetUsd),
    run: usdDraft(overview.limits.runCostCapUsd),
    owner: usdDraft(overview.ownerDailyBudgetUsd),
    cap:
      overview.limits.routineCapOverride === null ? "" : String(overview.limits.routineCapOverride),
  }));
  const [failure, setFailure] = useState<string | null>(null);

  const report = (result: { readonly _tag: string }) => {
    if (result._tag === "Success") return true;
    setFailure(botFailure(squashAtomCommandFailure(result as never)) ?? gt`The request failed.`);
    return false;
  };

  const save = async () => {
    setFailure(null);
    const daily = parseUsd(draft.daily);
    const run = parseUsd(draft.run);
    const owner = parseUsd(draft.owner);
    if (daily === undefined || run === undefined || owner === undefined) {
      setFailure(gt`Enter amounts in US dollars, or leave a field empty for no limit.`);
      return;
    }
    const saved = report(
      await setLimits({
        environmentId,
        input: {
          botId: overview.botId,
          dailyBudgetUsd: daily,
          runCostCapUsd: run,
          ownerDailyBudgetUsd: owner,
        },
      }),
    );
    if (!saved || !canAdmin) return;
    const cap = draft.cap.trim() === "" ? null : Number(draft.cap);
    if (cap !== null && (!Number.isInteger(cap) || cap < 0)) {
      setFailure(gt`The routine limit must be a whole number.`);
      return;
    }
    if (cap === overview.limits.routineCapOverride) return;
    report(
      await setCap({ environmentId, input: { botId: overview.botId, routineCapOverride: cap } }),
    );
  };

  const field = (
    key: keyof typeof draft,
    label: string,
    placeholder: string,
    disabled: boolean,
  ) => (
    <div className="grid gap-1">
      <Label htmlFor={`${overview.botId}-${key}`}>{label}</Label>
      <Input
        id={`${overview.botId}-${key}`}
        inputMode="decimal"
        value={draft[key]}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))}
      />
    </div>
  );

  return (
    <div className="grid gap-3 px-3 pb-3 sm:px-4">
      {overview.routines.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>This bot has no routines yet.</T>
        </p>
      ) : (
        <ul className="grid gap-1.5">
          {overview.routines.map((routine) => (
            <li
              key={routine.taskId}
              className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm"
            >
              <span className="font-medium">{routine.title}</span>
              <HealthBadge health={routine.health} />
              {routine.enabled ? null : (
                <Badge variant="outline">{gt({ context: "routine state" })`Paused`}</Badge>
              )}
              <span className="text-muted-foreground">
                {[
                  spendText(routine.spentTodayUsd, null, m),
                  routine.lastRun === null
                    ? null
                    : gt`last run $${{ cost: routine.lastRun.costUsd.toFixed(2) }}`,
                  routine.pause === null ? null : routinePauseText(routine.pause, m),
                ]
                  .filter((part) => part !== null)
                  .join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-sm text-muted-foreground">
        {spendText(overview.ownerSpentTodayUsd, overview.ownerDailyBudgetUsd, m)}{" "}
        <T>across the owner's bots</T>
      </p>
      {overview.alerts.length > 0 ? (
        <ul className="grid gap-1 text-sm" aria-label={gt`Alerts`}>
          {overview.alerts.slice(0, 5).map((alert) => (
            <li key={alert.id} className="text-warning-foreground">
              {alert.message}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-4">
        {field("daily", gt`Bot daily budget (USD)`, gt`No limit`, !canOperate)}
        {field("run", gt`Cost cap per run (USD)`, gt`No limit`, !canOperate)}
        {field("owner", gt`Owner daily budget (USD)`, gt`No limit`, !canOperate)}
        {field("cap", gt`Routine limit (Admin)`, String(overview.routineCap), !canAdmin)}
      </div>
      {failure ? (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      ) : null}
      <div>
        <Button size="xs" variant="outline" disabled={!canOperate} onClick={() => void save()}>
          <T>Save limits</T>
        </Button>
      </div>
    </div>
  );
}
