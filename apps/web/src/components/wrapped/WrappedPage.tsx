/* oxlint-disable shadcn/no-arbitrary-values -- Wrapped editorial shell matches the Graphic Wrapped nightly obsidian + indigo/violet horizon system */
import { useNavigate } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";

import {
  type EnvironmentWrappedStatus,
  resolveWrappedTimeZone,
  useWrapped,
  WRAPPED_YEAR,
} from "../../state/wrapped";
import { T3_WORDMARK_PATH, T3_WORDMARK_VIEWBOX } from "../t3WordmarkPath";
import { Button } from "../ui/button";
import { HorizonGabrielWrapped } from "./HorizonGabrielWrapped";

const NIGHT_HORIZON_RULE =
  "linear-gradient(90deg, rgba(49,46,129,0.5) 0%, #6366F1 28%, #8B5CF6 62%, rgba(30,41,59,0.4) 100%)";
const NIGHT_REFLECTION_BG =
  "radial-gradient(90% 75% at 36% 0%, rgba(129,140,248,0.28) 0%, rgba(109,40,217,0.16) 38%, rgba(15,23,42,0.08) 72%, rgba(11,13,18,0) 100%), linear-gradient(180deg, rgba(79,70,229,0.34) 0%, rgba(67,56,202,0.2) 22%, rgba(30,27,75,0.26) 56%, rgba(11,13,18,0.96) 100%)";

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

function GraphicWrappedShell({
  isPulling = false,
  showHeader = true,
  children,
}: {
  readonly isPulling?: boolean;
  readonly showHeader?: boolean;
  readonly children: React.ReactNode;
}) {
  return (
    <div
      className="dark fixed inset-0 z-50 flex h-dvh w-screen flex-col justify-between overflow-hidden bg-[#0B0D12] text-[#F4EFE6]"
      style={{
        fontFamily: '"Inter Variable","Inter",-apple-system,BlinkMacSystemFont,sans-serif',
      }}
    >
      <style>{`@keyframes wrappedHorizonSweep{0%{transform:translateX(-100%)}100%{transform:translateX(260%)}}`}</style>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0"
        style={{ top: "66.5%", background: NIGHT_REFLECTION_BG }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 h-[2px] overflow-hidden"
        style={{ top: "66.5%", background: NIGHT_HORIZON_RULE }}
      >
        {isPulling ? (
          <div
            className="h-full w-[38%]"
            style={{
              background:
                "linear-gradient(90deg, rgba(244,239,230,0) 0%, rgba(199,210,254,0.95) 50%, rgba(244,239,230,0) 100%)",
              animation: "wrappedHorizonSweep 1.35s cubic-bezier(.4,0,.2,1) infinite",
            }}
          />
        ) : null}
      </div>

      {showHeader ? (
        <header
          className={cn(
            "relative z-10 flex items-center justify-between px-[clamp(24px,4.4vw,88px)] text-[clamp(19px,1.85vw,26px)] leading-none font-semibold tracking-[-0.02em]",
            isElectron ? "pt-[clamp(38px,4.4vh,46px)]" : "pt-[clamp(16px,3.2vh,34px)]",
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

function WrappedLaunchScreen({
  environments,
  readyCount,
  isPulling,
  canStart,
  allFailedOrDenied,
  onStart,
  onRetry,
  onOpenConnections,
  onClose,
}: {
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly readyCount: number;
  readonly isPulling: boolean;
  readonly canStart: boolean;
  readonly allFailedOrDenied: boolean;
  readonly onStart: () => void;
  readonly onRetry: () => void;
  readonly onOpenConnections: () => void;
  readonly onClose: () => void;
}) {
  const totalCount = environments.length;
  const connectedCount = environments.filter((env) => env.isConnected).length;
  const offlineCount = Math.max(0, totalCount - connectedCount);

  return (
    <GraphicWrappedShell isPulling={isPulling} showHeader={false}>
      {/* Upper zone sitting directly on the 66.5% horizon — matches Gabriel's CoverBeat */}
      <div
        className="absolute inset-x-0 flex items-end justify-between gap-8 px-[clamp(24px,4.4vw,88px)]"
        style={{ bottom: "33.5%" }}
      >
        <div className="min-w-0">
          <div className="mb-[clamp(14px,2.2vh,28px)] text-[clamp(24px,4vw,64px)] leading-none font-semibold tracking-[-0.032em] whitespace-nowrap">
            <T>Code Wrapped</T>{" "}
            <span className="text-[#818CF8]">
              <Var>{WRAPPED_YEAR}</Var>
            </span>
          </div>
          <svg
            viewBox={T3_SVG_VIEWBOX}
            aria-label="T3"
            role="img"
            className="block h-[clamp(112px,26vh,310px)] w-auto max-w-full text-[#F4EFE6]"
          >
            <path d={T3_WORDMARK_PATH} fill="currentColor" />
          </svg>
        </div>

        {/* Desktop device roster anchored cleanly above the horizon on the right */}
        <div className="hidden max-w-sm flex-col items-end gap-3 pb-4 sm:flex">
          <div className="font-mono text-xs font-semibold tracking-[0.12em] text-[#F4EFE6]/55 uppercase">
            {isPulling ? (
              <T>
                Pulling data · <Var>{readyCount}</Var>/<Var>{Math.max(1, connectedCount)}</Var>
              </T>
            ) : offlineCount > 0 ? (
              <T>
                <Var>{readyCount}</Var> of <Var>{totalCount}</Var> ready
              </T>
            ) : (
              <T>
                <Var>{readyCount}</Var> ready
              </T>
            )}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {environments.map((env) => {
              const isDone = env.summary !== null && !env.isPending;
              const isLoading = env.isConnected && (env.isPending || (!isDone && !env.hasError));
              return (
                <span
                  key={env.environmentId}
                  className="inline-flex items-center gap-2 rounded-[10px] border border-[#F4EFE6]/10 bg-[#F4EFE6]/[0.06] px-3 py-1.5 font-mono text-xs font-semibold tracking-[0.06em] text-[#F4EFE6]/90 uppercase"
                >
                  <span
                    className={cn("size-2 rounded-full", isLoading && "animate-pulse")}
                    style={{
                      backgroundColor: isDone
                        ? "#6EE7B7"
                        : isLoading
                          ? "#818CF8"
                          : "rgba(244,239,230,0.28)",
                    }}
                  />
                  <span>{env.label}</span>
                  <span
                    className="text-[10px]"
                    style={{
                      color: isDone ? "#6EE7B7" : isLoading ? "#A5B4FC" : "rgba(244,239,230,0.4)",
                    }}
                  >
                    {isDone ? <T>Ready</T> : isLoading ? <T>Pulling</T> : <T>Offline</T>}
                  </span>
                </span>
              );
            })}
          </div>
        </div>
      </div>

      {/* Reflection zone below the 66.5% horizon: reflected T3 + mobile devices + Start Wrapped CTA */}
      <div
        className="absolute inset-x-0 bottom-0 flex flex-col justify-between px-[clamp(24px,4.4vw,88px)] pb-[clamp(24px,4vh,44px)]"
        style={{ top: "66.5%" }}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none overflow-hidden"
          style={{
            height: "clamp(72px, 16vh, 190px)",
            WebkitMaskImage:
              "linear-gradient(180deg, rgba(0,0,0,0.52) 0%, rgba(0,0,0,0.18) 55%, rgba(0,0,0,0) 100%)",
            maskImage:
              "linear-gradient(180deg, rgba(0,0,0,0.52) 0%, rgba(0,0,0,0.18) 55%, rgba(0,0,0,0) 100%)",
          }}
        >
          <svg
            viewBox={T3_SVG_VIEWBOX}
            className="block h-[clamp(112px,26vh,310px)] w-auto max-w-full -scale-y-100 text-[#E8E4F8]"
          >
            <path d={T3_WORDMARK_PATH} fill="currentColor" />
          </svg>
        </div>

        {/* Mobile device pills */}
        <div className="flex flex-wrap items-center gap-2 sm:hidden">
          {environments.map((env) => {
            const isDone = env.summary !== null && !env.isPending;
            const isLoading = env.isConnected && (env.isPending || (!isDone && !env.hasError));
            return (
              <span
                key={env.environmentId}
                className="inline-flex items-center gap-1.5 rounded-[8px] border border-[#F4EFE6]/10 bg-[#F4EFE6]/[0.07] px-2.5 py-1 font-mono text-[11px] font-semibold tracking-[0.06em] text-[#F4EFE6]/90 uppercase"
              >
                <span
                  className={cn("size-1.5 rounded-full", isLoading && "animate-pulse")}
                  style={{
                    backgroundColor: isDone
                      ? "#6EE7B7"
                      : isLoading
                        ? "#818CF8"
                        : "rgba(244,239,230,0.28)",
                  }}
                />
                {env.label}
              </span>
            );
          })}
        </div>

        {/* Action bar */}
        <div className="flex items-center justify-between gap-4 sm:justify-end">
          <div className="flex items-center gap-2">
            <Button size="lg" variant="ghost" onClick={onClose}>
              <T>Back</T>
            </Button>
            <Button size="lg" variant="ghost" onClick={onOpenConnections}>
              <T>Connect devices</T>
            </Button>
          </div>
          {allFailedOrDenied || (offlineCount > 0 && readyCount === 0 && !isPulling) ? (
            <Button size="lg" variant="outline" onClick={onRetry}>
              <T>Retry</T>
            </Button>
          ) : (
            <Button size="lg" disabled={!canStart} onClick={onStart}>
              {isPulling && !canStart ? <T>Pulling data…</T> : <T>Start Wrapped</T>}
            </Button>
          )}
        </div>
      </div>
    </GraphicWrappedShell>
  );
}

function NoPromptsScreen({ onNewThread }: { readonly onNewThread: () => void }) {
  return (
    <GraphicWrappedShell>
      <div className="flex flex-1 flex-col justify-start px-[clamp(24px,4.4vw,88px)] pt-[clamp(48px,10vh,120px)]">
        <div className="max-w-3xl">
          <h1 className="-ml-[0.03em] text-[clamp(3rem,8.5vw,7rem)] leading-[0.94] font-bold tracking-[-0.056em]">
            <span className="block">
              <T>No prompts</T>
            </span>
            <span className="block text-[#818CF8]">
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
  const live = useWrapped(WRAPPED_YEAR, resolveWrappedTimeZone());
  const [started, setStarted] = useState(false);
  const [beatIndex, setBeatIndex] = useState(1);
  const [hideMoney, setHideMoney] = useState(false);

  const handleClose = () => {
    void navigate({ to: "/" });
  };
  const handleOpenUsage = () => {
    void navigate({ to: "/usage" });
  };
  const handleOpenConnections = () => {
    void navigate({ to: "/settings/connections" });
  };

  const totalCount = live.environments.length;
  const readyCount = live.environments.filter((env) => env.summary !== null).length;
  const anyConnectedPending = live.environments.some((env) => env.isConnected && env.isPending);
  const allFailedOrDenied =
    totalCount > 0 &&
    !anyConnectedPending &&
    readyCount === 0 &&
    live.environments.every((env) => !env.canReadDiagnostics || env.hasError);

  if (!started || live.storyModel === null) {
    return (
      <WrappedLaunchScreen
        environments={live.environments}
        readyCount={readyCount}
        isPulling={anyConnectedPending || (totalCount === 0 && live.storyModel === null)}
        canStart={live.storyModel !== null && readyCount > 0}
        allFailedOrDenied={allFailedOrDenied}
        onStart={() => setStarted(true)}
        onRetry={() => window.location.reload()}
        onOpenConnections={handleOpenConnections}
        onClose={handleClose}
      />
    );
  }

  const model = live.storyModel;
  if (model.isEmpty) {
    return <NoPromptsScreen onNewThread={handleClose} />;
  }

  return (
    <HorizonGabrielWrapped
      model={model}
      initialBeatIndex={beatIndex}
      hideMoney={hideMoney}
      setHideMoney={setHideMoney}
      onBeatChange={setBeatIndex}
      onClose={handleClose}
      onOpenUsage={handleOpenUsage}
    />
  );
}
