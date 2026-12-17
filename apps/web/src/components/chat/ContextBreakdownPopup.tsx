import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  keptProviderTurns,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProviderUsageWindow,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { plural, T, useGT, useMessages, part as gtPart } from "gt-react";
import { useState } from "react";

import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import {
  useClientSettings,
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useQuietThreadProjection, useQuietThreadVisibleTurnItems } from "../../state/entities";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  AUTO_COMPACT_WINDOWS,
  contextRows,
  contextUsedTokens,
  countFileReads,
  limitLevel,
  type LimitLevel,
  planLimitWindows,
  type ContextRow,
} from "./contextBreakdown.logic";

const BAR_CELLS = 100;

const KIND_CELL_CLASS: Record<ContextRow["kind"], string> = {
  used: "bg-foreground",
  buffer: "bg-foreground/40",
  free: "bg-foreground/10",
  deferred: "bg-transparent",
};

function barCells(rows: readonly ContextRow[], maxTokens: number): ContextRow["kind"][] {
  const cells: ContextRow["kind"][] = [];
  let cumulative = 0;
  for (const row of rows) {
    if (row.kind === "deferred") continue;
    cumulative += row.tokens;
    const end = Math.min(BAR_CELLS, Math.round((cumulative / maxTokens) * BAR_CELLS));
    while (cells.length < end) cells.push(row.kind);
  }
  return cells;
}

function UsageBar({ cells }: { cells: readonly ContextRow["kind"][] }) {
  return (
    <div className="grid grid-cols-[repeat(25,minmax(0,1fr))] gap-px" aria-hidden="true">
      {Array.from({ length: BAR_CELLS }, (_, index) => (
        <span
          key={index}
          className={cn(
            "aspect-square",
            cells[index] ? KIND_CELL_CLASS[cells[index]] : "bg-foreground/5",
          )}
        />
      ))}
    </div>
  );
}

export const LIMIT_LEVEL_TEXT: Record<LimitLevel, string> = {
  normal: "text-info",
  high: "text-warning",
  critical: "text-destructive",
};

const LIMIT_LEVEL_BG: Record<LimitLevel, string> = {
  normal: "bg-info",
  high: "bg-warning",
  critical: "bg-destructive",
};

const percentOf = (value: number, max: number) =>
  max <= 0 ? 0 : Math.max(0, Math.min(100, (value / max) * 100));

/** The collapsed view of the grid: used and buffer, with a tick where auto-compact fires. */
function ContextBar({
  cells,
  maxTokens,
  autoCompactThreshold,
}: {
  cells: readonly ContextRow["kind"][];
  maxTokens: number;
  autoCompactThreshold: number | null;
}) {
  const used = cells.filter((kind) => kind === "used").length;
  const buffer = cells.filter((kind) => kind === "buffer").length;
  return (
    <div className="relative h-1.5 rounded-full bg-foreground/10" aria-hidden="true">
      <div className="absolute inset-0 flex overflow-hidden rounded-full">
        <span className="bg-foreground" style={{ width: `${used}%` }} />
        <span className="bg-foreground/40" style={{ width: `${buffer}%` }} />
      </div>
      {autoCompactThreshold !== null ? (
        <span
          className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-warning"
          style={{ left: `${percentOf(autoCompactThreshold, maxTokens)}%` }}
        />
      ) : null}
    </div>
  );
}

function AutoCompactPicker({
  environmentId,
  instanceId,
  driver,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
  driver: ProviderInstanceConfig["driver"];
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const instance =
    useEnvironmentSettings(environmentId, (settings) => settings.providerInstances?.[instanceId]) ??
    ({ driver } satisfies ProviderInstanceConfig);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const persist = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const config =
    instance.config !== null && typeof instance.config === "object"
      ? (instance.config as Record<string, unknown>)
      : {};
  const current = typeof config.autoCompactWindow === "string" ? config.autoCompactWindow : "";
  const label = (value: string) =>
    value === "" ? gt`Auto` : formatContextWindowTokens(Number(value), locale);
  const choose = async (value: string) => {
    if (value === current) return;
    const { autoCompactWindow: _omit, ...rest } = config;
    const next: ProviderInstanceConfig = {
      ...instance,
      config: value === "" ? rest : { ...rest, autoCompactWindow: value },
    };
    const result = await persist({ operation: "upsert", instanceId, instance: next });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title: gt`Could not update provider instance` });
    }
  };
  if (!canManage) return <span className="text-muted-foreground">{label(current)}</span>;
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="xs"
                className="w-20 justify-between"
                aria-label={gt`Auto-compact window: ${{ window: label(current) }}`}
              />
            }
          />
        }
        label={gt`Applies from the next turn`}
      >
        {label(current)}
        <ChevronDownIcon />
      </SharedTooltipTrigger>
      <MenuPopup align="end" width="content" className="w-(--anchor-width)">
        <MenuRadioGroup value={current} onValueChange={(value: string) => void choose(value)}>
          {AUTO_COMPACT_WINDOWS.map((value) => (
            <MenuRadioItem key={value} value={value} closeOnClick>
              {label(value)}
            </MenuRadioItem>
          ))}
          {AUTO_COMPACT_WINDOWS.some((value) => value === current) ? null : (
            <MenuRadioItem value={current} closeOnClick>
              {label(current)}
            </MenuRadioItem>
          )}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function PlanLimitRow({ window, now }: { window: ServerProviderUsageWindow; now: number }) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const resetsIn = formatResetsIn(window, now, m);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate">{window.label}</span>
        {resetsIn ? <span className="shrink-0 text-muted-foreground">{resetsIn}</span> : null}
        <span
          className={cn("shrink-0 tabular-nums", LIMIT_LEVEL_TEXT[limitLevel(window.usedPercent)])}
        >
          {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining }}% left`}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-foreground/10" aria-hidden="true">
        <div
          className={cn("h-full rounded-full", LIMIT_LEVEL_BG[limitLevel(window.usedPercent)])}
          style={{ width: `${displayed}%` }}
        />
      </div>
    </div>
  );
}

function FileReadPath({ path, workspaceRoot }: { path: string; workspaceRoot: string | null }) {
  const display = formatWorkspaceRelativePath(path, workspaceRoot ?? undefined);
  const split = display.lastIndexOf("/") + 1;
  return (
    <SharedTooltipTrigger
      render={<span className="flex min-w-0 flex-1 font-mono" />}
      label={path}
      variant="path"
    >
      <span className="shrink-0">{display.slice(split)}</span>
      <span className="min-w-0 truncate text-muted-foreground">{display.slice(0, split)}</span>
    </SharedTooltipTrigger>
  );
}

/** Mounts only while the popover is open, so it reads the thread here and keeps the composer light. */
export function ContextBreakdownPopup({
  usedTokens,
  maxTokens,
  autoCompactThreshold,
  environmentId,
  threadId,
  workspaceRoot,
  providerInstanceId,
}: {
  usedTokens: number;
  maxTokens: number;
  autoCompactThreshold: number | null;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  workspaceRoot: string | null;
  providerInstanceId: ProviderInstanceId | null;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId))?.find(
    (entry) => entry.instanceId === providerInstanceId,
  );
  const limitWindows = planLimitWindows(provider);
  // Mounts on open, so resets count from when the popover opened.
  const [now] = useState(Date.now);
  const locale = useFormattingLocale();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const visibleItems = useQuietThreadVisibleTurnItems(threadRef);
  const providerThread = projection?.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const categories =
    (projection
      ? latestProviderTurnTokenUsage(keptProviderTurns(projection), projection, providerThread)
      : null
    )?.categories ?? null;
  const fileReads = countFileReads(visibleItems.map(({ item }) => item));
  const percentFormat = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const rows = categories === null ? null : contextRows(categories, maxTokens);
  const shownRows = rows?.filter((row) => row.kind !== "deferred") ?? [];
  const deferredRows = rows?.filter((row) => row.kind === "deferred") ?? [];
  const headerTokens = rows === null ? usedTokens : contextUsedTokens(rows);
  const cells =
    rows === null
      ? Array.from(
          { length: Math.round((usedTokens / maxTokens) * BAR_CELLS) },
          () => "used" as const,
        )
      : barCells(rows, maxTokens);
  const tokens = (value: number) => formatContextWindowTokens(value, locale);

  return (
    <div className="flex w-72 flex-col gap-3 text-xs" data-context-breakdown>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex cursor-pointer items-baseline justify-between gap-2 text-left"
      >
        <span className="flex items-center gap-1 font-medium text-sm">
          <ChevronRightIcon
            className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
            aria-hidden="true"
          />
          {gt`Context`}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {gt`${{ used: tokens(headerTokens) }} / ${{ max: tokens(maxTokens) }}`}
        </span>
      </button>
      {expanded ? (
        <UsageBar cells={cells} />
      ) : (
        <ContextBar
          cells={cells}
          maxTokens={maxTokens}
          autoCompactThreshold={autoCompactThreshold}
        />
      )}
      {!expanded ? null : rows === null ? (
        <span className="text-muted-foreground">
          <T>Breakdown not available for this provider</T>
        </span>
      ) : (
        <div className="flex flex-col gap-1">
          {shownRows.map((row) => (
            <div key={row.id} className="flex items-center gap-2">
              <span
                className={cn("size-2 shrink-0", KIND_CELL_CLASS[row.kind])}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">{row.name}</span>
              <span className="tabular-nums text-muted-foreground">{tokens(row.tokens)}</span>
              <span className="w-12 text-right tabular-nums text-muted-foreground">
                {row.percent === null ? "–" : `${percentFormat.format(row.percent)}%`}
              </span>
            </div>
          ))}
          {deferredRows.length > 0 ? (
            <>
              <span className="mt-1 text-muted-foreground">{gt`Loaded on demand`}</span>
              {deferredRows.map((row) => (
                <div key={row.id} className="flex items-center gap-2 text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">{row.name}</span>
                  <span className="tabular-nums">{tokens(row.tokens)}</span>
                  <span className="w-12 text-right">–</span>
                </div>
              ))}
            </>
          ) : null}
        </div>
      )}
      {autoCompactThreshold !== null || provider?.driver === "claudeAgent" ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">
            {autoCompactThreshold !== null
              ? gt`Auto-compact at ${{ tokens: tokens(autoCompactThreshold) }}`
              : gt`Auto-compact`}
          </span>
          {provider?.driver === "claudeAgent" && providerInstanceId !== null ? (
            <AutoCompactPicker
              environmentId={environmentId}
              instanceId={providerInstanceId}
              driver={provider.driver}
            />
          ) : null}
        </div>
      ) : null}
      {expanded && fileReads.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="font-medium">{gt`Files read`}</span>
          <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
            {fileReads.map(({ path, count }) => (
              <div key={path} className="flex items-center gap-2">
                <FileReadPath path={path} workspaceRoot={workspaceRoot} />
                {count >= 2 ? (
                  <span className="shrink-0 text-foreground">
                    {gt`${plural(
                      { count },
                      {
                        one: gtPart`read ${{ count }} time`,
                        other: gtPart`read ${{ count }} times`,
                      },
                    )}`}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {limitWindows.length > 0 ? (
        <div className="flex flex-col gap-2 border-t pt-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-medium">{gt`Plan usage limits`}</span>
            {provider?.auth.label ? (
              <span className="min-w-0 truncate text-muted-foreground">{provider.auth.label}</span>
            ) : null}
          </div>
          {limitWindows.map((window) => (
            <PlanLimitRow key={window.id} window={window} now={now} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
