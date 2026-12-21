/* oxlint-disable shadcn/no-arbitrary-values -- Wrapped editorial shell matches the Graphic Wrapped nightly obsidian + indigo/violet horizon system */
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { wrappedUsageIntro, type WrappedPlayback } from "@t3tools/client-runtime/state/wrapped";
import { buildWrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { isElectron } from "~/env";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { useRelayEnvironmentDiscovery } from "~/state/environments";
import { relayEnvironmentDiscovery } from "~/state/relay";

import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  type EnvironmentWrappedStatus,
  resolveWrappedTimeZone,
  useWrapped,
  WRAPPED_YEAR,
} from "../../state/wrapped";
import { T3_WORDMARK_PATH, T3_WORDMARK_VIEWBOX } from "../t3WordmarkPath";
import { Button } from "../ui/button";
import { UsageAccessQuestion } from "../usage/UsageAccessDialog";
import { HorizonGabrielWrapped, type WrappedAppearance } from "./HorizonGabrielWrapped";

const NIGHT_HORIZON_RULE =
  "linear-gradient(90deg, rgba(49,46,129,0.5) 0%, #6366F1 28%, #8B5CF6 62%, rgba(30,41,59,0.4) 100%)";
const DAY_HORIZON_RULE =
  "linear-gradient(90deg, rgba(79,70,229,0.22) 0%, #4F46E5 28%, #7C3AED 62%, rgba(99,102,241,0.18) 100%)";
const NIGHT_REFLECTION_BG =
  "radial-gradient(90% 75% at 36% 0%, rgba(129,140,248,0.28) 0%, rgba(109,40,217,0.16) 38%, rgba(15,23,42,0.08) 72%, rgba(11,13,18,0) 100%), linear-gradient(180deg, rgba(79,70,229,0.34) 0%, rgba(67,56,202,0.2) 22%, rgba(30,27,75,0.26) 56%, rgba(11,13,18,0.96) 100%)";
const DAY_REFLECTION_BG =
  "radial-gradient(90% 75% at 36% 0%, rgba(99,102,241,0.18) 0%, rgba(124,58,237,0.10) 38%, rgba(79,70,229,0.03) 72%, rgba(243,240,232,0) 100%), linear-gradient(180deg, rgba(79,70,229,0.14) 0%, rgba(99,102,241,0.07) 26%, rgba(243,240,232,0.5) 64%, rgba(243,240,232,0.96) 100%)";

const T3_SVG_VIEWBOX = `${T3_WORDMARK_VIEWBOX.x} ${T3_WORDMARK_VIEWBOX.y} ${T3_WORDMARK_VIEWBOX.width} ${T3_WORDMARK_VIEWBOX.height}`;

function T3HeaderMark() {
  return (
    <svg
      viewBox={T3_SVG_VIEWBOX}
      fill="currentColor"
      aria-hidden="true"
      className="h-[0.84em] w-auto"
    >
      <path d={T3_WORDMARK_PATH} />
    </svg>
  );
}

const APPLE_FADE_CSS = `
@keyframes wrappedHorizonSweep{0%{transform:translate3d(-100%,0,0)}100%{transform:translate3d(260%,0,0)}}
@keyframes wrappedCanvasIn{
  0%{opacity:0}
  100%{opacity:1}
}
@keyframes wrappedCanvasOut{
  0%{opacity:1}
  100%{opacity:0}
}
@keyframes wrappedStageIn{
  0%{opacity:0}
  100%{opacity:1}
}
@keyframes wrappedStageOut{
  0%{opacity:1;transform:scale3d(1,1,1)}
  100%{opacity:0;transform:scale3d(.988,.988,1)}
}
@keyframes wrappedHorizonDraw{
  0%{opacity:0;transform:scale3d(0,1,1)}
  100%{opacity:1;transform:scale3d(1,1,1)}
}
@keyframes wrappedReflectionIn{
  0%{opacity:0}
  100%{opacity:1}
}
@keyframes wrappedStoryFadeIn{
  0%{opacity:0;transform:scale3d(.992,.992,1)}
  100%{opacity:1;transform:scale3d(1,1,1)}
}
@keyframes wrappedT3Rise{
  0%{opacity:0;transform:translate3d(0,18px,0)}
  100%{opacity:1;transform:translate3d(0,0,0)}
}
@keyframes wrappedT3Mirror{
  0%{opacity:0;transform:translate3d(0,-18px,0)}
  100%{opacity:1;transform:translate3d(0,0,0)}
}
[data-wrapped-canvas="in"]{contain:layout style paint;animation:wrappedCanvasIn 320ms cubic-bezier(.22,1,.36,1) both;will-change:opacity}
[data-wrapped-canvas="out"]{contain:layout style paint;animation:wrappedCanvasOut 280ms cubic-bezier(.32,.72,0,1) 60ms both;will-change:opacity;pointer-events:none}
[data-wrapped-stage="in"]{animation:wrappedStageIn 420ms cubic-bezier(.22,1,.36,1) both;will-change:opacity}
[data-wrapped-stage="out"]{animation:wrappedStageOut 220ms cubic-bezier(.32,.72,0,1) both;will-change:transform,opacity;pointer-events:none}
[data-wrapped-horizon-line]{transform-origin:center;animation:wrappedHorizonDraw 620ms cubic-bezier(.16,1,.3,1) 60ms both;will-change:transform,opacity}
[data-wrapped-reflection]{animation:wrappedReflectionIn 680ms cubic-bezier(.22,1,.36,1) 120ms both;will-change:opacity}
[data-wrapped-t3-up]{animation:wrappedT3Rise 640ms cubic-bezier(.22,1,.36,1) 120ms both;will-change:transform,opacity}
[data-wrapped-t3-down]{animation:wrappedT3Mirror 640ms cubic-bezier(.22,1,.36,1) 120ms both;will-change:transform,opacity}
[data-wrapped-story-bloom]{position:absolute;inset:0;contain:layout style paint;animation:wrappedStoryFadeIn 420ms cubic-bezier(.16,1,.3,1) both;will-change:transform,opacity}
@media (prefers-reduced-motion:reduce){
  [data-wrapped-canvas],[data-wrapped-stage],[data-wrapped-horizon-line],[data-wrapped-reflection],[data-wrapped-t3-up],[data-wrapped-t3-down],[data-wrapped-story-bloom]{animation:none !important}
}
`;

function GraphicWrappedShell({
  appearance,
  isPulling = false,
  showHeader = true,
  children,
}: {
  readonly appearance: WrappedAppearance;
  readonly isPulling?: boolean;
  readonly showHeader?: boolean;
  readonly children: React.ReactNode;
}) {
  const isLight = appearance === "light";
  return (
    <div
      className={cn(
        "absolute inset-0 flex h-full w-full flex-col justify-between overflow-hidden",
        isLight ? "bg-[#F3F0E8] text-[#0E1015]" : "dark bg-[#0B0D12] text-[#F4EFE6]",
      )}
      style={{
        fontFamily: '"Inter Variable","Inter",-apple-system,BlinkMacSystemFont,sans-serif',
      }}
    >
      <div
        aria-hidden="true"
        data-wrapped-reflection=""
        className="pointer-events-none absolute inset-x-0 bottom-0"
        style={{ top: "66.5%", background: isLight ? DAY_REFLECTION_BG : NIGHT_REFLECTION_BG }}
      />
      <div
        aria-hidden="true"
        data-wrapped-horizon-line=""
        className="pointer-events-none absolute inset-x-0 h-[2px] overflow-hidden"
        style={{ top: "66.5%", background: isLight ? DAY_HORIZON_RULE : NIGHT_HORIZON_RULE }}
      >
        {isPulling ? (
          <div
            className="h-full w-[38%]"
            style={{
              background: isLight
                ? "linear-gradient(90deg, rgba(79,70,229,0) 0%, rgba(255,255,255,0.95) 50%, rgba(79,70,229,0) 100%)"
                : "linear-gradient(90deg, rgba(244,239,230,0) 0%, rgba(199,210,254,0.95) 50%, rgba(244,239,230,0) 100%)",
              animation: "wrappedHorizonSweep 1.35s cubic-bezier(.4,0,.2,1) infinite",
              willChange: "transform",
            }}
          />
        ) : null}
      </div>

      {showHeader ? (
        <header
          className={cn(
            "relative z-10 flex items-center justify-between px-[clamp(24px,4.4vw,88px)] text-[clamp(19px,1.85vw,26px)] leading-none font-semibold tracking-[-0.02em]",
            isElectron ? "pt-[clamp(50px,5.6vh,60px)]" : "pt-[clamp(16px,3.2vh,34px)]",
          )}
        >
          <div className="flex items-baseline gap-[0.32em]">
            <T3HeaderMark />
            <span>
              <T>Code</T>
            </span>
          </div>
          <div>
            <T>
              Wrapped <Var>{WRAPPED_YEAR}</Var>
            </T>
          </div>
        </header>
      ) : null}

      <div className="relative z-10 flex flex-1 flex-col">{children}</div>
    </div>
  );
}

function deviceRank(env: EnvironmentWrappedStatus): number {
  if (env.summary !== null) return 3;
  if (env.isConnected) return 2;
  return 1;
}

function deduplicateDevices(
  environments: readonly EnvironmentWrappedStatus[],
  discoveredRelayEnvironments: readonly RelayClientEnvironmentRecord[],
): {
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly discovered: readonly RelayClientEnvironmentRecord[];
} {
  const byLabel = new Map<string, EnvironmentWrappedStatus>();
  for (const env of environments) {
    const key = env.label.trim().toLowerCase();
    const existing = byLabel.get(key);
    if (!existing || deviceRank(env) > deviceRank(existing)) {
      byLabel.set(key, env);
    }
  }
  const seenRelay = new Set<string>();
  const discovered: RelayClientEnvironmentRecord[] = [];
  for (const env of discoveredRelayEnvironments) {
    const key = env.label.trim().toLowerCase();
    if (byLabel.has(key) || seenRelay.has(key)) continue;
    seenRelay.add(key);
    discovered.push(env);
  }
  const byLength = (a: { readonly label: string }, b: { readonly label: string }) =>
    a.label.trim().length - b.label.trim().length || a.label.localeCompare(b.label);
  return {
    environments: Array.from(byLabel.values()).toSorted(byLength),
    discovered: discovered.toSorted(byLength),
  };
}

/* The three states differ only in opacity, so a screen reader gets the state in words. */
function DeviceName({
  env,
  appearance,
  className,
}: {
  readonly env: EnvironmentWrappedStatus;
  readonly appearance: WrappedAppearance;
  readonly className: string;
}) {
  const gt = useGT();
  const isLight = appearance === "light";
  const isDone = env.summary !== null;
  const isLoading = env.isPending;
  const name = env.label;
  const status = isDone
    ? gt`${{ name }}: ready`
    : isLoading
      ? gt`${{ name }}: still loading`
      : gt`${{ name }}: not available`;
  return (
    <div
      className={cn(
        "leading-none font-medium tracking-[-0.015em]",
        className,
        isLight
          ? isDone
            ? "text-[#0E1015]/85"
            : isLoading
              ? "animate-pulse text-[#0E1015]/55"
              : "text-[#0E1015]/35"
          : isDone
            ? "text-[#F4EFE6]/85"
            : isLoading
              ? "animate-pulse text-[#F4EFE6]/60"
              : "text-[#F4EFE6]/35",
      )}
    >
      <span aria-hidden="true">{name}</span>
      <span className="sr-only">{status}</span>
    </div>
  );
}

function DiscoveredRelayDevice({
  env,
  appearance,
  isConnecting,
  className,
  onConnect,
}: {
  readonly env: RelayClientEnvironmentRecord;
  readonly appearance: WrappedAppearance;
  readonly isConnecting: boolean;
  readonly className: string;
  readonly onConnect: (env: RelayClientEnvironmentRecord) => void;
}) {
  const isLight = appearance === "light";
  return (
    <button
      type="button"
      disabled={isConnecting}
      onClick={() => onConnect(env)}
      className={cn(
        "cursor-pointer leading-none font-medium tracking-[-0.015em] transition-colors disabled:cursor-default disabled:opacity-50",
        isLight
          ? "text-[#0E1015]/60 hover:text-[#0E1015]"
          : "text-[#F4EFE6]/60 hover:text-[#F4EFE6]",
        className,
      )}
    >
      {env.label}
      <span className={isLight ? "text-[#4F46E5]" : "text-[#818CF8]"}>
        {" · "}
        {isConnecting ? <T>Connecting…</T> : <T>Connect via T3 Connect</T>}
      </span>
    </button>
  );
}

function WrappedLaunchScreen({
  appearance,
  environments,
  discoveredRelayEnvironments,
  connectingRelayIds,
  readyCount,
  isPulling,
  canStart,
  allFailedOrDenied,
  onStart,
  onRetry,
  onConnectRelay,
  onConnectAllRelay,
  onOpenConnections,
  onClose,
}: {
  readonly appearance: WrappedAppearance;
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly discoveredRelayEnvironments: readonly RelayClientEnvironmentRecord[];
  readonly connectingRelayIds: ReadonlySet<EnvironmentId>;
  readonly readyCount: number;
  readonly isPulling: boolean;
  readonly canStart: boolean;
  readonly allFailedOrDenied: boolean;
  readonly onStart: () => void;
  readonly onRetry: () => void;
  readonly onConnectRelay: (env: RelayClientEnvironmentRecord) => void;
  readonly onConnectAllRelay: () => void;
  readonly onOpenConnections: () => void;
  readonly onClose: () => void;
}) {
  const isLight = appearance === "light";
  const { environments: uniqueEnvironments, discovered: uniqueDiscovered } = deduplicateDevices(
    environments,
    discoveredRelayEnvironments,
  );
  const totalCount = uniqueEnvironments.length;
  const connectedCount = uniqueEnvironments.filter((env) => env.isConnected).length;
  const offlineCount = Math.max(0, totalCount - connectedCount);

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Enter" || !canStart) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select, [role='button']")) {
      return;
    }
    event.preventDefault();
    onStart();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bind Enter/Escape keyboard shortcuts while launch screen is mounted
  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <GraphicWrappedShell appearance={appearance} isPulling={isPulling} showHeader={false}>
      {/* Upper zone sitting directly on the 66.5% horizon — matches Gabriel's CoverBeat */}
      <div
        className="absolute inset-x-0 flex items-end justify-between gap-8 px-[clamp(24px,4.4vw,88px)]"
        style={{ bottom: "33.5%" }}
      >
        <div className="min-w-0">
          <div className="mb-[clamp(14px,2.2vh,28px)] overflow-hidden">
            <div
              data-wrapped-t3-up=""
              className="text-[clamp(24px,4vw,64px)] leading-none font-semibold tracking-[-0.032em] whitespace-nowrap"
            >
              <T>Code Wrapped</T>{" "}
              <span className={isLight ? "text-[#4F46E5]" : "text-[#818CF8]"}>
                <Var>{WRAPPED_YEAR}</Var>
              </span>
            </div>
          </div>
          <div className="overflow-hidden">
            <svg
              data-wrapped-t3-up=""
              viewBox={T3_SVG_VIEWBOX}
              preserveAspectRatio="xMinYMax meet"
              aria-label="T3"
              role="img"
              className={cn(
                "block h-[clamp(112px,26vh,310px)] w-auto max-w-full",
                isLight ? "text-[#0E1015]" : "text-[#F4EFE6]",
              )}
            >
              <path d={T3_WORDMARK_PATH} fill="currentColor" />
            </svg>
          </div>
        </div>

        {/* Desktop device list anchored cleanly above the horizon on the right */}
        {uniqueEnvironments.length > 0 || uniqueDiscovered.length > 0 ? (
          <div className="hidden max-w-md flex-col items-end gap-2 pb-4 sm:flex">
            {uniqueEnvironments.map((env) => (
              <DeviceName
                key={env.environmentId}
                env={env}
                appearance={appearance}
                className="text-[clamp(14px,1.2vw,18px)]"
              />
            ))}
            {uniqueDiscovered.map((env) => (
              <DiscoveredRelayDevice
                key={env.environmentId}
                env={env}
                appearance={appearance}
                isConnecting={connectingRelayIds.has(env.environmentId)}
                className="text-[clamp(14px,1.2vw,18px)]"
                onConnect={onConnectRelay}
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* Reflection zone below the 66.5% horizon: reflected T3 + mobile devices + Start Wrapped CTA */}
      <div
        className="absolute inset-x-0 bottom-0 flex flex-col justify-between gap-4 px-[clamp(24px,4.4vw,88px)] pb-[clamp(24px,4vh,44px)]"
        style={{ top: "66.5%" }}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none min-h-0 shrink overflow-hidden"
          style={{
            height: "clamp(72px, 16vh, 190px)",
            WebkitMaskImage: isLight
              ? "linear-gradient(180deg, rgba(0,0,0,0.34) 0%, rgba(0,0,0,0.12) 55%, rgba(0,0,0,0) 100%)"
              : "linear-gradient(180deg, rgba(0,0,0,0.52) 0%, rgba(0,0,0,0.18) 55%, rgba(0,0,0,0) 100%)",
            maskImage: isLight
              ? "linear-gradient(180deg, rgba(0,0,0,0.34) 0%, rgba(0,0,0,0.12) 55%, rgba(0,0,0,0) 100%)"
              : "linear-gradient(180deg, rgba(0,0,0,0.52) 0%, rgba(0,0,0,0.18) 55%, rgba(0,0,0,0) 100%)",
          }}
        >
          <div data-wrapped-t3-down="">
            <svg
              viewBox={T3_SVG_VIEWBOX}
              preserveAspectRatio="xMinYMax meet"
              className={cn(
                "block h-[clamp(112px,26vh,310px)] w-auto max-w-full -scale-y-100",
                isLight ? "text-[#312E81]" : "text-[#E8E4F8]",
              )}
            >
              <path d={T3_WORDMARK_PATH} fill="currentColor" />
            </svg>
          </div>
        </div>

        {/* Mobile device list */}
        {uniqueEnvironments.length > 0 || uniqueDiscovered.length > 0 ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 sm:hidden">
            {uniqueEnvironments.map((env) => (
              <DeviceName
                key={env.environmentId}
                env={env}
                appearance={appearance}
                className="text-sm"
              />
            ))}
            {uniqueDiscovered.map((env) => (
              <DiscoveredRelayDevice
                key={env.environmentId}
                env={env}
                appearance={appearance}
                isConnecting={connectingRelayIds.has(env.environmentId)}
                className="text-sm"
                onConnect={onConnectRelay}
              />
            ))}
          </div>
        ) : null}

        {/* Action bar */}
        {/* Three buttons do not fit one phone-width row, so there the main action takes its own row. */}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end sm:gap-4">
          {/* Pulled out by the buttons' own padding so their labels line up with the main action's edges. */}
          <div className="flex items-center justify-between gap-2 max-sm:-mx-3.5 sm:justify-start">
            <Button size="lg" variant="ghost" onClick={onClose}>
              <T>Back</T>
            </Button>
            {offlineCount > 0 && readyCount > 0 ? (
              <Button size="lg" variant="ghost" onClick={onRetry}>
                <T>Reconnect</T>
              </Button>
            ) : null}
            <Button size="lg" variant="ghost" onClick={onOpenConnections}>
              <T>Connect devices</T>
            </Button>
          </div>
          {allFailedOrDenied || (offlineCount > 0 && readyCount === 0 && !isPulling) ? (
            <Button size="lg" variant="outline" className="w-full sm:w-auto" onClick={onRetry}>
              <T>Reconnect</T>
            </Button>
          ) : totalCount === 0 && discoveredRelayEnvironments.length > 0 && !isPulling ? (
            <Button size="lg" className="w-full sm:w-auto" onClick={onConnectAllRelay}>
              <T>Connect all</T>
            </Button>
          ) : (
            <Button size="lg" className="w-full sm:w-auto" disabled={!canStart} onClick={onStart}>
              {isPulling && !canStart ? <T>Pulling data…</T> : <T>Start Wrapped</T>}
            </Button>
          )}
        </div>
      </div>
    </GraphicWrappedShell>
  );
}

function NoPromptsScreen({
  appearance,
  onNewThread,
}: {
  readonly appearance: WrappedAppearance;
  readonly onNewThread: () => void;
}) {
  return (
    <GraphicWrappedShell appearance={appearance}>
      <div className="flex flex-1 flex-col justify-start px-[clamp(24px,4.4vw,88px)] pt-[clamp(48px,10vh,120px)]">
        <div className="max-w-3xl">
          <h1 className="-ml-[0.03em] text-[clamp(3rem,8.5vw,7rem)] leading-[0.94] font-bold tracking-[-0.056em]">
            <span className="block">
              <T>No prompts</T>
            </span>
            <span
              className={cn("block", appearance === "light" ? "text-[#4F46E5]" : "text-[#818CF8]")}
            >
              <T>yet.</T>
            </span>
          </h1>
          <div className="mt-8">
            <Button size="lg" onClick={onNewThread}>
              <T>New thread</T>
            </Button>
          </div>
        </div>
      </div>
    </GraphicWrappedShell>
  );
}

export function WrappedPage() {
  const navigate = useNavigate();
  const { resolvedTheme } = useTheme();
  const appearance: WrappedAppearance = resolvedTheme === "light" ? "light" : "dark";
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const registerEnvironment = useAtomCommand(environmentCatalog.register, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  const relayDiscovery = useRelayEnvironmentDiscovery();
  const live = useWrapped(WRAPPED_YEAR, resolveWrappedTimeZone());
  const m = useMessages();
  const [playback, setPlayback] = useState<WrappedPlayback | null>(null);
  const [beatIndex, setBeatIndex] = useState(1);
  const [hideMoney, setHideMoney] = useState(false);
  const [connectingRelayIds, setConnectingRelayIds] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  const [exitingTo, setExitingTo] = useState<"/" | "/settings/connections" | null>(null);

  const refreshRelayOnOpen = useEffectEvent(() => {
    if (!relayDiscovery.refreshing && !relayDiscovery.offline) {
      void refreshRelayEnvironments();
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- trigger one T3 Connect device discovery refresh when opening Wrapped
  useEffect(() => {
    refreshRelayOnOpen();
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- complete navigation after the liquid-glass exit animation finishes
  useEffect(() => {
    if (!exitingTo) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      void navigate({ to: exitingTo });
      return;
    }
    const timer = window.setTimeout(() => {
      void navigate({ to: exitingTo });
    }, 340);
    return () => window.clearTimeout(timer);
  }, [exitingTo, navigate]);

  const savedEnvironmentIds = new Set(live.environments.map((env) => env.environmentId));
  const discoveredRelayEnvironments = Array.from(relayDiscovery.environments.values())
    .map((item) => item.environment)
    .filter((env) => !savedEnvironmentIds.has(env.environmentId));

  const handleConnectRelay = (env: RelayClientEnvironmentRecord) => {
    setConnectingRelayIds((prev) => new Set([...prev, env.environmentId]));
    void registerEnvironment(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: env.environmentId,
          label: env.label,
        }),
      }),
    ).finally(() => {
      setConnectingRelayIds((prev) => {
        const next = new Set(prev);
        next.delete(env.environmentId);
        return next;
      });
    });
  };

  const handleConnectAllRelay = () => {
    for (const env of discoveredRelayEnvironments) {
      if (!connectingRelayIds.has(env.environmentId)) {
        handleConnectRelay(env);
      }
    }
  };

  const handleClose = () => {
    setExitingTo("/");
  };
  const handleOpenConnections = () => {
    setExitingTo("/settings/connections");
  };
  const handleReconnect = () => {
    for (const env of live.environments) {
      if (!env.isPending && (!env.isConnected || env.hasError)) {
        void retryNow(env.environmentId);
      }
    }
  };

  const totalCount = live.environments.length;
  const readyCount = live.environments.filter((env) => env.summary !== null).length;
  const isPulling =
    live.isPending ||
    connectingRelayIds.size > 0 ||
    (totalCount === 0 && relayDiscovery.refreshing);
  const allFailedOrDenied =
    totalCount > 0 &&
    !isPulling &&
    readyCount === 0 &&
    live.environments.every((env) => !env.canReadDiagnostics || env.hasError);

  const isExiting = exitingTo !== null;
  const frozenModel =
    playback && playback.prompts.length === 0 ? buildWrappedStoryModel(playback.summary) : null;

  let content: React.ReactNode;
  if (playback && playback.prompts.length > 0) {
    content = (
      <div className="h-full overflow-y-auto bg-background px-5 py-12 text-foreground">
        <UsageAccessQuestion
          prompts={playback.prompts}
          intro={m(wrappedUsageIntro)}
          onContinue={async (grants) => setPlayback(await playback.continueWith(grants))}
        />
      </div>
    );
  } else if (frozenModel === null) {
    content = (
      <WrappedLaunchScreen
        appearance={appearance}
        environments={live.environments}
        discoveredRelayEnvironments={discoveredRelayEnvironments}
        connectingRelayIds={connectingRelayIds}
        readyCount={readyCount}
        isPulling={isPulling}
        canStart={!isPulling && live.playback !== null}
        allFailedOrDenied={allFailedOrDenied}
        onStart={() => {
          if (!isPulling && live.playback !== null) {
            setPlayback(live.playback);
          }
        }}
        onRetry={handleReconnect}
        onConnectRelay={handleConnectRelay}
        onConnectAllRelay={handleConnectAllRelay}
        onOpenConnections={handleOpenConnections}
        onClose={handleClose}
      />
    );
  } else if (frozenModel.isEmpty) {
    content = <NoPromptsScreen appearance={appearance} onNewThread={handleClose} />;
  } else {
    content = (
      <div data-wrapped-story-bloom="">
        <HorizonGabrielWrapped
          model={frozenModel}
          appearance={appearance}
          initialBeatIndex={beatIndex}
          hideMoney={hideMoney}
          setHideMoney={setHideMoney}
          onBeatChange={setBeatIndex}
          onClose={handleClose}
        />
      </div>
    );
  }

  return (
    <div
      data-wrapped-canvas={isExiting ? "out" : "in"}
      className={cn(
        "fixed inset-0 z-[60] h-dvh w-screen overflow-hidden",
        appearance === "light" ? "bg-[#F3F0E8]" : "bg-[#0B0D12]",
      )}
    >
      <style>{APPLE_FADE_CSS}</style>
      <div
        data-wrapped-stage={isExiting ? "out" : "in"}
        className="relative h-full w-full overflow-hidden"
      >
        {content}
      </div>
    </div>
  );
}
