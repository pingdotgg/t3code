/* oxlint-disable shadcn/no-arbitrary-values -- Wrapped editorial shell matches the Graphic Wrapped nightly obsidian + indigo/violet horizon system */
import { useNavigate } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";

import { resolveWrappedTimeZone, useWrapped, WRAPPED_YEAR } from "../../state/wrapped";
import { T3_WORDMARK_PATH, T3_WORDMARK_VIEWBOX } from "../t3WordmarkPath";
import { Button } from "../ui/button";
import { HorizonGabrielWrapped } from "./HorizonGabrielWrapped";

const NIGHT_HORIZON_RULE =
  "linear-gradient(90deg, rgba(49,46,129,0.5) 0%, #6366F1 28%, #8B5CF6 62%, rgba(30,41,59,0.4) 100%)";
const NIGHT_REFLECTION_BG =
  "radial-gradient(90% 75% at 36% 0%, rgba(129,140,248,0.28) 0%, rgba(109,40,217,0.16) 38%, rgba(15,23,42,0.08) 72%, rgba(11,13,18,0) 100%), linear-gradient(180deg, rgba(79,70,229,0.34) 0%, rgba(67,56,202,0.2) 22%, rgba(30,27,75,0.26) 56%, rgba(11,13,18,0.96) 100%)";

function T3HeaderMark() {
  return (
    <svg
      viewBox={`${T3_WORDMARK_VIEWBOX.x} ${T3_WORDMARK_VIEWBOX.y} ${T3_WORDMARK_VIEWBOX.width} ${T3_WORDMARK_VIEWBOX.height}`}
      fill="currentColor"
      aria-hidden="true"
      className="h-[0.84em] w-auto"
    >
      <path d={T3_WORDMARK_PATH} />
    </svg>
  );
}

function GraphicWrappedShell({ children }: { readonly children: React.ReactNode }) {
  return (
    <div
      className="dark fixed inset-0 z-50 flex h-dvh w-screen flex-col justify-between overflow-hidden bg-[#0B0D12] text-[#F4EFE6]"
      style={{
        fontFamily: '"Inter Variable","Inter",-apple-system,BlinkMacSystemFont,sans-serif',
      }}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0"
        style={{ top: "66.5%", background: NIGHT_REFLECTION_BG }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 h-[2px]"
        style={{ top: "66.5%", background: NIGHT_HORIZON_RULE }}
      />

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

      <div className="relative z-10 flex flex-1 flex-col justify-start px-[clamp(24px,4.4vw,88px)] pt-[clamp(48px,10vh,120px)]">
        {children}
      </div>
      <div className="h-8" />
    </div>
  );
}

function ScanningScreen({
  environments,
  readyCount,
  onSkipWait,
  onClose,
}: {
  readonly environments: readonly {
    readonly environmentId: string;
    readonly label: string;
    readonly isConnected: boolean;
    readonly isPending: boolean;
    readonly summary: unknown;
  }[];
  readonly readyCount: number;
  readonly onSkipWait?: (() => void) | undefined;
  readonly onClose: () => void;
}) {
  return (
    <GraphicWrappedShell>
      <div className="max-w-4xl">
        <h1 className="-ml-[0.03em] text-[clamp(3rem,8.8vw,7.5rem)] leading-[0.94] font-bold tracking-[-0.056em] text-[#F4EFE6]">
          <span className="block">
            <T>Scanning your</T>
          </span>
          <span className="block text-[#818CF8]">
            <T>
              <Var>{WRAPPED_YEAR}</Var>.
            </T>
          </span>
        </h1>
        <p className="mt-[clamp(12px,2vh,22px)] text-[clamp(18px,2.4vw,34px)] leading-[1.18] font-semibold tracking-[-0.026em] text-[#F4EFE6]/65">
          {environments.length > 1 ? (
            <T>
              Gathering orchestration &amp; usage across <Var>{environments.length}</Var> connected
              environments.
            </T>
          ) : (
            <T>Reading local orchestration history and provider token logs.</T>
          )}
        </p>
        {environments.length > 0 ? (
          <div className="mt-7 flex flex-wrap gap-2.5">
            {environments.map((env) => {
              const isDone = env.summary !== null && !env.isPending;
              return (
                <span
                  key={env.environmentId}
                  className="inline-flex items-center gap-2 rounded-[10px] bg-[#F4EFE6]/10 px-3 py-1.5 font-mono text-xs font-semibold tracking-[0.08em] text-[#F4EFE6]/85 uppercase"
                >
                  <span
                    className="size-2 rounded-full"
                    style={{
                      backgroundColor: isDone
                        ? "#6EE7B7"
                        : env.isConnected
                          ? "#818CF8"
                          : "rgba(244,239,230,0.3)",
                    }}
                  />
                  {env.label}
                </span>
              );
            })}
          </div>
        ) : null}
        <div className="mt-8 flex flex-wrap items-center gap-3">
          {readyCount > 0 && onSkipWait ? (
            <Button size="lg" variant="outline" onClick={onSkipWait}>
              <T>
                Continue with <Var>{readyCount}</Var> ready
              </T>
            </Button>
          ) : null}
          <Button size="lg" variant="ghost" onClick={onClose}>
            <T>Back</T>
          </Button>
        </div>
      </div>
    </GraphicWrappedShell>
  );
}

function OfflineMachinesScreen({
  readyCount,
  totalCount,
  onContinue,
  onRetry,
  onClose,
}: {
  readonly readyCount: number;
  readonly totalCount: number;
  readonly onContinue: () => void;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}) {
  const offlineCount = Math.max(1, totalCount - readyCount);
  return (
    <GraphicWrappedShell>
      <div className="max-w-3xl">
        <h1 className="-ml-[0.03em] text-[clamp(3rem,8.5vw,7rem)] leading-[0.94] font-bold tracking-[-0.056em]">
          <span className="block">
            {offlineCount === 1 ? (
              <T>One machine</T>
            ) : (
              <T>
                <Var>{offlineCount}</Var> machines
              </T>
            )}
          </span>
          <span className="block text-[#818CF8]">
            <T>offline.</T>
          </span>
        </h1>
        <p className="mt-[clamp(12px,2vh,22px)] text-[clamp(18px,2.4vw,32px)] font-semibold tracking-[-0.026em] text-[#F4EFE6]/65">
          <T>
            <Var>{readyCount}</Var> of <Var>{totalCount}</Var> machines ready.
          </T>
        </p>
        <div className="mt-8 flex flex-wrap items-center gap-3">
          {readyCount > 0 ? (
            <Button size="lg" onClick={onContinue}>
              <T>View available stats</T>
            </Button>
          ) : null}
          <Button size="lg" variant="outline" onClick={onRetry}>
            <T>Retry</T>
          </Button>
          <Button size="lg" variant="ghost" onClick={onClose}>
            <T>Back</T>
          </Button>
        </div>
      </div>
    </GraphicWrappedShell>
  );
}

function NoPromptsScreen({ onNewThread }: { readonly onNewThread: () => void }) {
  return (
    <GraphicWrappedShell>
      <div className="max-w-3xl">
        <h1 className="-ml-[0.03em] text-[clamp(3rem,8.5vw,7rem)] leading-[0.94] font-bold tracking-[-0.056em]">
          <span className="block">
            <T>No prompts</T>
          </span>
          <span className="block text-[#818CF8]">
            <T>yet.</T>
          </span>
        </h1>
        <p className="mt-[clamp(12px,2vh,22px)] text-[clamp(18px,2.4vw,32px)] font-semibold tracking-[-0.026em] text-[#F4EFE6]/65">
          <T>Start a thread to get going.</T>
        </p>
        <div className="mt-8">
          <Button size="lg" onClick={onNewThread}>
            <T>New thread</T>
          </Button>
        </div>
      </div>
    </GraphicWrappedShell>
  );
}

export function WrappedPage() {
  const navigate = useNavigate();
  const live = useWrapped(WRAPPED_YEAR, resolveWrappedTimeZone());
  const [ignoredOffline, setIgnoredOffline] = useState(false);
  const [skippedPending, setSkippedPending] = useState(false);
  const [beatIndex, setBeatIndex] = useState(0);
  const [hideMoney, setHideMoney] = useState(false);

  const handleClose = () => {
    void navigate({ to: "/" });
  };
  const handleOpenUsage = () => {
    void navigate({ to: "/usage" });
  };

  const totalCount = live.environments.length;
  const connectedCount = live.environments.filter((env) => env.isConnected).length;
  const readyCount = live.environments.filter((env) => env.summary !== null).length;
  const anyConnectedPending = live.environments.some((env) => env.isConnected && env.isPending);
  const hasOffline = totalCount > 0 && connectedCount < totalCount;
  const allFailedOrDenied =
    totalCount > 0 &&
    !anyConnectedPending &&
    readyCount === 0 &&
    live.environments.every((env) => !env.canReadDiagnostics || env.hasError);

  if (hasOffline && !ignoredOffline) {
    return (
      <OfflineMachinesScreen
        readyCount={connectedCount}
        totalCount={totalCount}
        onContinue={() => setIgnoredOffline(true)}
        onRetry={() => window.location.reload()}
        onClose={handleClose}
      />
    );
  }

  if (allFailedOrDenied) {
    return <NoPromptsScreen onNewThread={handleClose} />;
  }

  if (live.storyModel === null || (anyConnectedPending && !skippedPending)) {
    return (
      <ScanningScreen
        environments={live.environments}
        readyCount={readyCount}
        onSkipWait={readyCount > 0 ? () => setSkippedPending(true) : undefined}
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
