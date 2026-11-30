import { quotaProviderBrand } from "@t3tools/client-runtime/provider-clients";
import { secondTick } from "@t3tools/client-runtime/clock";
import type { ProviderDriverKind, ServerProvider } from "@t3tools/contracts";
import {
  collectDashboardLimitPools,
  displayLimitWindows,
  paceRemainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { GaugeIcon } from "lucide-react";
import { useSyncExternalStore, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { useVisibility } from "./tvAmbientVisibility";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { TvQuotaMeter } from "./TvControls";
import { useConnectedTvProviderPresentations } from "./tvUsageData";

export const AMBIENT_PANEL =
  "min-h-0 min-w-0 rounded-3xl border border-(--silk-soft-edge) bg-(--tv-ambient-panel) shadow-(--silk-settings-card-shadow)";
export const AMBIENT_MUTED = "text-tv-muted";
export const AMBIENT_KICKER = "text-xs font-medium tracking-widest text-(--silk-violet) uppercase";

const noSubscription = () => () => {};
export function useAmbientNow() {
  const visible = useVisibility();
  return useSyncExternalStore(
    visible ? secondTick.subscribe : noSubscription,
    secondTick.getSnapshot,
  );
}

export function AmbientProviderIcon({
  driver,
  name,
  provider,
  quotaBrand,
}: {
  driver: ProviderDriverKind;
  name: string;
  provider?: ServerProvider | undefined;
  quotaBrand?: string | undefined;
}) {
  return (
    <ProviderInstanceIcon
      driverKind={driver}
      displayName={name}
      accentColor={provider?.accentColor}
      acpRegistryIconUrl={provider?.iconUrl}
      quotaBrand={quotaBrand}
      iconClassName="size-[1em]"
      className="text-lg"
    />
  );
}

export function AmbientQuotaPool({ wall = false }: { wall?: boolean }) {
  const gt = useGT();
  const presentations = useConnectedTvProviderPresentations();
  const now = useAmbientNow();
  const minute = Math.floor(now / 60_000) * 60_000;
  const pools = collectDashboardLimitPools(presentations, minute);
  const capacity = wall ? 6 : 2;
  return (
    <section
      aria-label={gt("Live model quota pool")}
      data-tv-ambient-quota
      className={`${AMBIENT_PANEL} flex flex-col gap-2 bg-(image:--tv-ambient-quota-bg) p-3.5 2xl:gap-3 2xl:p-5`}
    >
      <header className="flex min-w-0 items-center justify-between gap-2">
        <h2 className="flex min-w-0 items-center gap-2 font-semibold">
          <GaugeIcon className="size-4 shrink-0 text-(--silk-green)" aria-hidden="true" />
          <T>Live model quota pool</T>
        </h2>
        {pools.length > capacity ? (
          <span className={`${AMBIENT_MUTED} shrink-0 text-xs`}>
            {gt("+{count} more", { count: pools.length - capacity })}
          </span>
        ) : null}
      </header>
      {pools.length ? (
        <div
          className={cn(
            "grid grid-cols-2 gap-2.5 2xl:gap-3.5",
            wall && "min-h-0 flex-1 content-center",
            wall && pools.length > 4 && "grid-cols-3",
          )}
        >
          {pools.slice(0, capacity).map((pool) => {
            const windows = displayLimitWindows(pool);
            const window = windows.reduce<(typeof windows)[number] | undefined>(
              (lowest, candidate) =>
                !lowest || candidate.remainingPercent < lowest.remainingPercent
                  ? candidate
                  : lowest,
              undefined,
            );
            if (!window) return null;
            const name =
              pool.displayName ??
              quotaProviderBrand(pool.brand)?.label ??
              providerClients.get(pool.driver)?.label ??
              pool.driver;
            const reset = window.resets.find(({ at }) => at > now);
            const single = window.members.length === 1 ? window.members[0]?.window : undefined;
            return (
              <AmbientQuotaReading
                key={pool.key}
                icon={
                  <AmbientProviderIcon driver={pool.driver} name={name} quotaBrand={pool.brand} />
                }
                name={name}
                label={window.label}
                remaining={window.remainingPercent}
                pace={single ? paceRemainingPercent(single, now) : null}
                reset={reset?.at}
                now={now}
                compact={!wall}
              />
            );
          })}
        </div>
      ) : (
        <p className={`${AMBIENT_MUTED} text-sm`}>
          <T>No connected provider is reporting quotas.</T>
        </p>
      )}
    </section>
  );
}

export function AmbientQuotaReading({
  icon,
  name,
  label,
  remaining,
  pace,
  reset,
  now,
  compact = false,
}: {
  icon: ReactNode;
  name: string;
  label: string;
  remaining: number;
  pace: number | null;
  reset?: number | undefined;
  now: number;
  compact?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="grid min-w-0 content-center gap-1 rounded-xl border border-(--tv-ambient-quota-edge) bg-(--tv-ambient-quota-tile) px-2.5 py-1.5 leading-tight">
      <div className="flex min-w-0 items-center gap-1.5 text-sm">
        {icon}
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        <strong className="shrink-0 text-(--silk-green)">{remaining}%</strong>
      </div>
      <TvQuotaMeter remaining={remaining} label={label} pace={pace} />
      {!compact ? (
        <p className={`${AMBIENT_MUTED} truncate text-xs`}>
          {reset === undefined
            ? label
            : gt("Next reset in {duration}", { duration: formatDuration(reset - now, m) })}
        </p>
      ) : null}
    </div>
  );
}
