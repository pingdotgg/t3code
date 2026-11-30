import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  ScopedThreadRef,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { paceRemainingPercent, remainingPercent } from "@t3tools/shared/usageLimits";
import { T, useGT, useLocale } from "gt-react";
import { TvLedContextMeter } from "~/components/usage/LedQuotaMeter";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useQuietThreadProjection } from "~/state/entities";
import { TV_MUTED, TvDetail, TvQuotaMeter } from "./TvControls";

export function TvTelemetry({
  thread,
  shell,
  provider,
  showContext,
  showUsage,
  model,
}: {
  thread: ScopedThreadRef | null;
  shell: EnvironmentThreadShell | null;
  provider: ServerProvider | undefined;
  showContext: boolean;
  showUsage: boolean;
  model?: string | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const data = useQuietThreadProjection(showContext ? thread : null)?.projection;
  const providerThread = data?.providerThreads.find(
    (entry) => entry.id === shell?.activeProviderThreadId,
  );
  const usage = data
    ? latestProviderTurnTokenUsage(data.providerTurns, data, providerThread)
    : null;
  const context = data
    ? deriveLatestContextWindowSnapshot(data.visibleTurnItems, usage, providerThread)
    : null;
  const windows =
    provider?.usageLimits?.windows.filter(
      (window) =>
        !window.modelIds || window.modelIds.includes(model ?? shell?.modelSelection.model ?? ""),
    ) ?? [];
  const format = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  return (
    <>
      {showContext ? (
        <TvDetail title={gt("Context window")}>
          {context?.usedTokens != null ? (
            <>
              <p className="font-mono">
                {format.format(context.usedTokens)} /{" "}
                {context.maxTokens == null ? "–" : format.format(context.maxTokens)}
              </p>
              {context.usedPercentage !== null ? (
                <TvLedContextMeter
                  ariaLabel={gt("Context window")}
                  usedPercent={context.usedPercentage}
                />
              ) : null}
            </>
          ) : (
            <p className={TV_MUTED}>
              <T>No context data reported</T>
            </p>
          )}
        </TvDetail>
      ) : null}
      {showUsage ? (
        <TvDetail title={gt("Usage limits")}>
          {windows.length === 0 ? (
            <p className={TV_MUTED}>
              <T>No quota data reported</T>
            </p>
          ) : null}
          {windows.length > 0 ? <TvQuotaWindows windows={windows} /> : null}
        </TvDetail>
      ) : null}
    </>
  );
}

function TvQuotaWindows({ windows }: { windows: readonly ServerProviderUsageWindow[] }) {
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}Z`);
  return windows.map((window) => {
    const remaining = remainingPercent(window);
    return (
      <div key={window.id} className="space-y-1.5">
        <p className="flex flex-wrap justify-between gap-1 text-tv-small">
          <span>{window.label}</span>
          <span className="text-(--silk-cyan)">
            {gt("{percent}% remaining", { percent: remaining })}
          </span>
        </p>
        <TvQuotaMeter
          remaining={remaining}
          label={window.label}
          pace={paceRemainingPercent(window, now)}
        />
      </div>
    );
  });
}
