import { use, useState, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { MessageResolver } from "../../i18n/messages";
import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadProjection } from "../../state/entities";
import { formatChatTimestampTooltip, formatDateTimeTimestamp } from "../../timestampFormat";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "~/lib/utils";
import type { ChatMessage } from "../../types";
import { Button } from "../ui/button";
import { TimelineRowCtx } from "./timelineRowContext";
import { resolveResponseStats, type ResponseStats } from "./responseStats";

/** Per-response tokens, timing, and time since the last prompt, revealed on hover. */
export function ResponseStatsStrip({ message }: { readonly message: ChatMessage }) {
  const ctx = use(TimelineRowCtx);
  const enabled = useClientSettings((settings) => settings.responseStatsEnabled);
  if (!enabled || ctx.threadRef === null || message.streaming) return null;
  return <ResponseStatsStripEnabled message={message} />;
}

function ResponseStatsStripEnabled({ message }: { readonly message: ChatMessage }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const structure = useQuietThreadProjection(ctx.threadRef);
  const nowMinute = useNowMinute();
  const [open, setOpen] = useState(false);

  const stats =
    structure === null
      ? null
      : // minuteTick snapshots are UTC wall-clock without a zone; Date.parse would read them as local.
        resolveResponseStats(structure.projection, message, Date.parse(`${nowMinute}:00Z`));
  if (stats === null) return null;

  const inputLabel =
    stats.inputTokens === null
      ? null
      : m(
          msg({ context: "response stats, input tokens" })`${{
            tokens: formatContextWindowTokens(stats.inputTokens, locale),
          }} in`,
        );
  const outputLabel =
    stats.outputTokens === null
      ? null
      : m(
          msg({ context: "response stats, output tokens" })`${{
            tokens: formatContextWindowTokens(stats.outputTokens, locale),
          }} out`,
        );
  // Cache writes are fresh tokens billed into the prompt, not hits; only cache reads count.
  const cachedInputTokens = stats.cachedInputTokens ?? 0;
  const cachedPercent =
    stats.inputTokens !== null && stats.inputTokens > 0 && cachedInputTokens > 0
      ? Math.round((cachedInputTokens / stats.inputTokens) * 100)
      : null;
  const durationLabel =
    stats.durationMs === null ? null : formatResponseDuration(stats.durationMs, m);
  const sincePromptLabel =
    stats.sincePromptMs === null || stats.promptAtMs === null
      ? null
      : formatGap(stats.sincePromptMs, stats.promptAtMs, ctx.timestampFormat, m);

  if (
    inputLabel === null &&
    outputLabel === null &&
    cachedPercent === null &&
    durationLabel === null &&
    sincePromptLabel === null
  ) {
    return null;
  }

  return (
    <div className="mt-1.5">
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-dashed border-border/70 pt-1 text-xs tabular-nums text-muted-foreground transition-opacity duration-200",
          open
            ? "opacity-100"
            : "opacity-0 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100",
        )}
      >
        {inputLabel !== null ? <span>{inputLabel}</span> : null}
        {outputLabel !== null ? <span>{outputLabel}</span> : null}
        {cachedPercent !== null ? (
          <span>
            {m(
              msg({ context: "response stats, cached input share" })`${{
                percent: cachedPercent,
              }}% cached`,
            )}
          </span>
        ) : null}
        {durationLabel !== null ? <span>{durationLabel}</span> : null}
        {sincePromptLabel !== null ? (
          <span>
            {m(
              msg({ context: "response stats, live gap since the user's prompt" })`${{
                gap: sincePromptLabel,
              }} since your last prompt`,
            )}
          </span>
        ) : null}
        <Button
          type="button"
          size="micro"
          variant="ghost-muted"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
          className="ms-auto"
        >
          {open ? gt`Hide details` : gt`Details`}
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3", open && "rotate-180 motion-reduce:transition-none")}
          />
        </Button>
      </div>
      {open ? (
        <ResponseStatsDetails
          stats={stats}
          timestampFormat={ctx.timestampFormat}
          m={m}
          locale={locale}
        />
      ) : null}
    </div>
  );
}

function ResponseStatsDetails({
  stats,
  timestampFormat,
  m,
  locale,
}: {
  readonly stats: ResponseStats;
  readonly timestampFormat: TimestampFormat;
  readonly m: MessageResolver;
  readonly locale: string | undefined;
}) {
  const startedIso = stats.startedAtMs === null ? null : new Date(stats.startedAtMs).toISOString();
  const completedIso =
    stats.completedAtMs === null ? null : new Date(stats.completedAtMs).toISOString();
  const previousResponseAtMs = stats.previousResponseAtMs;
  const previousIso =
    previousResponseAtMs === null ? null : new Date(previousResponseAtMs).toISOString();
  const latencyMs =
    stats.startedAtMs !== null && stats.promptAtMs !== null
      ? Math.max(0, stats.startedAtMs - stats.promptAtMs)
      : null;
  const throughput =
    stats.outputTokens !== null && stats.durationMs !== null && stats.durationMs > 0
      ? Math.round((stats.outputTokens / stats.durationMs) * 1000)
      : null;

  const candidateRows: Array<{ readonly label: string; readonly value: ReactNode } | null> = [
    stats.inputTokens !== null || stats.outputTokens !== null
      ? {
          label: m(msg({ context: "response stats detail row" })`Input`),
          value: (
            <>
              {stats.inputTokens === null
                ? m(msg({ context: "response stats detail, unknown value" })`unknown`)
                : formatContextWindowTokens(stats.inputTokens, locale)}
              {(stats.uncachedInputTokens ?? 0) > 0 ? (
                <span className="text-muted-foreground">
                  {m(
                    msg({ context: "response stats detail, uncached input" })` · ${{
                      tokens: (stats.uncachedInputTokens ?? 0).toLocaleString(locale),
                    }} uncached`,
                  )}
                </span>
              ) : null}
              {(stats.cachedInputTokens ?? 0) > 0 ? (
                <span className="text-muted-foreground">
                  {m(
                    msg({ context: "response stats detail, cache read" })` · ${{
                      tokens: (stats.cachedInputTokens ?? 0).toLocaleString(locale),
                    }} cached`,
                  )}
                </span>
              ) : null}
              {(stats.cacheCreationTokens ?? 0) > 0 ? (
                <span className="text-muted-foreground">
                  {m(
                    msg({ context: "response stats detail, cache write" })` · ${{
                      tokens: (stats.cacheCreationTokens ?? 0).toLocaleString(locale),
                    }} cache write`,
                  )}
                </span>
              ) : null}
            </>
          ),
        }
      : null,
    stats.inputTokens !== null || stats.outputTokens !== null
      ? {
          label: m(msg({ context: "response stats detail row" })`Output`),
          value: (
            <>
              {stats.outputTokens === null
                ? m(msg({ context: "response stats detail, unknown value" })`unknown`)
                : formatContextWindowTokens(stats.outputTokens, locale)}
              {(stats.reasoningTokens ?? 0) > 0 ? (
                <span className="text-muted-foreground">
                  {m(
                    msg({ context: "response stats detail, reasoning output" })` · ${{
                      tokens: (stats.reasoningTokens ?? 0).toLocaleString(locale),
                    }} reasoning`,
                  )}
                </span>
              ) : null}
              {stats.usageComplete ? null : (
                <span className="text-muted-foreground">
                  {m(msg({ context: "response stats detail, partial usage" })` · partial`)}
                </span>
              )}
            </>
          ),
        }
      : null,
    startedIso !== null
      ? {
          label: m(msg({ context: "response stats detail row" })`Started`),
          value: (
            <>
              {formatChatTimestampTooltip(startedIso, timestampFormat, m)}
              {latencyMs !== null ? (
                <span className="text-muted-foreground">
                  {m(
                    msg({ context: "response stats detail, delay after the prompt" })` · ${{
                      delay: formatResponseDuration(latencyMs, m),
                    }} after your prompt`,
                  )}
                </span>
              ) : null}
            </>
          ),
        }
      : null,
    completedIso !== null
      ? {
          label: m(msg({ context: "response stats detail row" })`Finished`),
          value: (
            <>
              {formatChatTimestampTooltip(completedIso, timestampFormat, m)}
              {stats.durationMs !== null ? (
                <span className="text-muted-foreground">
                  {m(
                    msg({ context: "response stats detail, total duration" })` · ${{
                      duration: formatResponseDuration(stats.durationMs, m),
                    }} total`,
                  )}
                </span>
              ) : null}
            </>
          ),
        }
      : null,
    throughput !== null
      ? {
          label: m(msg({ context: "response stats detail row" })`Throughput`),
          value: m(
            msg({ context: "response stats detail, output tokens per second" })`≈ ${{
              rate: throughput,
            }} out/s`,
          ),
        }
      : null,
    stats.gapAfterPreviousMs !== null && previousIso !== null && previousResponseAtMs !== null
      ? {
          label: m(msg({ context: "response stats detail row" })`Since previous response`),
          value: (
            <>
              {formatGap(stats.gapAfterPreviousMs, previousResponseAtMs, timestampFormat, m)}
              <span className="text-muted-foreground">
                {m(
                  msg({
                    context: "response stats detail, previous response time",
                  })` · previous at ${{
                    time: formatChatTimestampTooltip(previousIso, timestampFormat, m),
                  }}`,
                )}
              </span>
            </>
          ),
        }
      : null,
  ];
  const rows = candidateRows.filter(
    (row): row is { readonly label: string; readonly value: ReactNode } => row !== null,
  );

  if (rows.length === 0) return null;

  return (
    <div className="mt-1 flex flex-col gap-1 rounded-lg border border-border/70 px-3 py-2 text-xs tabular-nums">
      {rows.map((row) => (
        <div key={row.label} className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3">
          <span className="text-muted-foreground">{row.label}</span>
          <span className="min-w-0 wrap-anywhere">{row.value}</span>
        </div>
      ))}
    </div>
  );
}

export function formatResponseDuration(ms: number, m: MessageResolver): string {
  const total = Math.max(0, ms);
  if (total < 1000) return m(msg`${{ ms: Math.round(total) }}ms`);
  const seconds = total / 1000;
  if (seconds < 60) {
    return m(
      msg`${{
        seconds: seconds < 10 ? seconds.toFixed(1) : String(Math.round(seconds)),
      }}s`,
    );
  }
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) {
    return rest > 0
      ? m(msg`${{ minutes }}m ${{ seconds: String(rest).padStart(2, "0") }}s`)
      : m(msg`${{ minutes }}m`);
  }
  const hours = Math.floor(minutes / 60);
  return m(msg`${{ hours }}h ${{ minutes: minutes % 60 }}m`);
}

/** GitHub-style relative age: `just now`, `45s`, `3m`, `2h`, `yesterday`, then an absolute date. */
function formatGap(
  ms: number,
  atMs: number,
  timestampFormat: TimestampFormat,
  m: MessageResolver,
): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 10) return m(msg`just now`);
  if (seconds < 60) return m(msg({ context: "elapsed time, seconds" })`${{ seconds }}s`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return m(msg`${{ minutes }}m`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return m(msg`${{ hours }}h`);
  if (hours < 48) return m(msg`yesterday`);
  return formatDateTimeTimestamp(new Date(atMs).toISOString(), timestampFormat);
}
