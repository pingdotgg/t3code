import { useAtomValue } from "@effect/atom-react";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  PonytailLevel,
  type EnvironmentId,
  type PonytailBand as PonytailBandSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { part, plural, useGT } from "gt-react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

const LEVELS = PonytailLevel.literals;

// Ponytail's own formats (hooks/band/board.ts), so both bands read alike.
const elapsed = (ms: number) => {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  const minutes = Math.round(s / 60);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};
const usd = (value: number | null) => (value === null ? "–" : `$${value.toFixed(2)}`);

/**
 * The ponytail plugin's band (github.com/DietrichGebert/ponytail) above a Claude thread's composer:
 * its level, and what the session cost, used and reused. One line until opened.
 */
export function PonytailBand(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Refetches when a turn completes; switching the level is itself a turn. */
  readonly completedTurns: number;
  readonly onLevel: (level: PonytailLevel) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [open, setOpen] = useLocalStorage("t3code:ponytail-band:open", false, Schema.Boolean);
  const result = useAtomValue(
    revisionedQuery(
      serverEnvironment.ponytailBand({
        environmentId: props.environmentId,
        input: { threadId: props.threadId },
      }),
      String(props.completedTurns),
    ),
  );
  const band: PonytailBandSnapshot | null = result._tag === "Success" ? result.value : null;
  if (!band?.shown) return null;

  const average = band.turns > 0 && band.costUsd !== null ? band.costUsd / band.turns : null;
  const reuse = band.reusePercent === null ? null : `${band.reusePercent}%`;
  const dot = (
    <span
      aria-hidden
      className={cn(band.level === "off" ? "text-muted-foreground" : "text-primary")}
    >
      ●
    </span>
  );

  if (!open) {
    return (
      <div
        data-ponytail-band
        className="flex items-center gap-3 px-2 pb-1 text-xs text-muted-foreground tabular-nums"
      >
        <Button
          variant="ghost"
          size="micro"
          aria-label={gt`Open the ponytail band`}
          onClick={() => setOpen(true)}
        >
          {dot}
          <span className="text-foreground">{band.level}</span>
        </Button>
        <span className="text-foreground">{usd(band.costUsd)}</span>
        {band.lastTurnCostUsd !== null ? (
          <span>{gt`last ${{ cost: usd(band.lastTurnCostUsd) }}`}</span>
        ) : null}
        <span>{elapsed(band.agentMs)}</span>
        {reuse !== null ? <span className="text-foreground">{gt`${{ reuse }} reuse`}</span> : null}
      </div>
    );
  }

  const columns = [
    {
      label: gt`cost`,
      value: usd(band.costUsd),
      sub:
        band.lastTurnCostUsd === null
          ? ""
          : gt`last ${{ cost: usd(band.lastTurnCostUsd) }} · ⌀ ${{ average: usd(average) }}`,
    },
    {
      label: gt`tokens`,
      value: formatContextWindowTokens(band.tokens, locale),
      sub: gt`${plural(
        { count: band.turns },
        { one: part`${{ count: band.turns }} turn`, other: part`${{ count: band.turns }} turns` },
      )}`,
    },
    {
      label: gt`agent time`,
      value: elapsed(band.agentMs),
      sub: band.turns > 0 ? `⌀ ${elapsed(band.agentMs / band.turns)} / turn` : "",
    },
    {
      label: gt`reuse`,
      value: reuse ?? "–",
      sub: gt`${{ used: band.reused }} used, ${{ created: band.created }} new`,
    },
  ];
  return (
    <div
      data-ponytail-band
      className="@container mb-1.5 flex flex-col gap-2 rounded-lg border bg-card px-2 py-1.5 text-xs tabular-nums"
    >
      <div className="flex items-center gap-1">
        {LEVELS.map((level) => (
          <Button
            key={level}
            variant={level === band.level ? "secondary" : "ghost"}
            size="micro"
            aria-pressed={level === band.level}
            onClick={() => props.onLevel(level)}
          >
            {level}
          </Button>
        ))}
        <span className="flex-1" />
        <Button variant="ghost" size="micro" onClick={() => setOpen(false)}>
          {gt`Compact`}
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2 border-t pt-1.5 @lg:grid-cols-4">
        {columns.map((column) => (
          <div key={column.label} className="min-w-0">
            <div className="text-muted-foreground">{column.label}</div>
            <div className="font-medium">{column.value}</div>
            <div className="truncate text-muted-foreground">{column.sub}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
