import { useAtomValue } from "@effect/atom-react";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  PonytailLevel,
  type EnvironmentId,
  type PonytailBand as PonytailBandSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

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
 * The ponytail plugin's band (github.com/DietrichGebert/ponytail) in a Claude thread's composer
 * header: what the session cost, used and reused, with details on click, and its level.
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
      className={cn(
        "size-1.5 rounded-full",
        band.level === "off" ? "bg-muted-foreground" : "bg-primary",
      )}
    />
  );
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
    <span
      data-ponytail-band
      data-composer-header-item
      className="flex min-w-0 items-center gap-0.5 tabular-nums"
    >
      <Popover>
        <PopoverTrigger render={<Button variant="ghost-muted" size="micro" className="min-w-0" />}>
          <span className="text-foreground">{usd(band.costUsd)}</span>
          {band.lastTurnCostUsd !== null ? (
            <span className="hidden @md/composer-surface:inline">
              {gt`· last ${{ cost: usd(band.lastTurnCostUsd) }}`}
            </span>
          ) : null}
          <span className="hidden @lg/composer-surface:inline">· {elapsed(band.agentMs)}</span>
          {reuse !== null ? (
            <span className="hidden @sm/composer-surface:inline">{gt`· ${{ reuse }} reuse`}</span>
          ) : null}
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" aria-label={gt`Session usage`}>
          <div className="grid grid-cols-2 gap-3 text-xs tabular-nums sm:grid-cols-4">
            {columns.map((column) => (
              <div key={column.label} className="min-w-0">
                <div className="text-muted-foreground">{column.label}</div>
                <div className="font-medium">{column.value}</div>
                <div className="truncate text-muted-foreground">{column.sub}</div>
              </div>
            ))}
          </div>
        </PopoverPopup>
      </Popover>
      <Menu>
        <MenuTrigger
          render={<Button variant="ghost" size="micro" aria-label={gt`Ponytail level`} />}
        >
          {dot}
          <span className="font-medium">{band.level}</span>
          <ChevronDownIcon className="text-muted-foreground" />
        </MenuTrigger>
        <MenuPopup side="top" align="end">
          <MenuRadioGroup
            aria-label={gt`Ponytail level`}
            value={band.level}
            onValueChange={(next: string) => {
              const level = LEVELS.find((candidate) => candidate === next);
              if (level !== undefined && level !== band.level) props.onLevel(level);
            }}
          >
            {LEVELS.map((level) => (
              <MenuRadioItem key={level} value={level} closeOnClick>
                <span className="flex items-center gap-3">
                  <span className="flex-1">{level}</span>
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </span>
  );
}
