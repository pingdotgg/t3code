/* oxlint-disable shadcn/no-arbitrary-values -- Wrapped editorial shell uses bespoke obsidian cinema palette and fluid clamp() display sizes */
import { buildWrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { Loader2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";

import { useWrapped } from "../../state/wrapped";
import { T3_WORDMARK_PATH, T3_WORDMARK_VIEWBOX } from "../t3WordmarkPath";
import { Button } from "../ui/button";
import { HorizonGabrielWrapped } from "./HorizonGabrielWrapped";
import { HorizonWrapped, type WrappedVersion } from "./HorizonWrapped";

function resolveInitialVersion(): WrappedVersion {
  if (typeof window === "undefined") return "horizon";
  const v = new URLSearchParams(window.location.search).get("v");
  return v === "gabriel" || v === "graphic" || v === "v2" ? "gabriel" : "horizon";
}

const WRAPPED_YEAR = 2026;

function resolveLocalTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function T3HeaderMark() {
  return (
    <svg
      viewBox={`${T3_WORDMARK_VIEWBOX.x} ${T3_WORDMARK_VIEWBOX.y} ${T3_WORDMARK_VIEWBOX.width} ${T3_WORDMARK_VIEWBOX.height}`}
      fill="currentColor"
      aria-hidden="true"
      className="h-[1em] w-auto"
    >
      <path d={T3_WORDMARK_PATH} />
    </svg>
  );
}

function HorizonShell({
  onClose,
  children,
}: {
  readonly onClose: () => void;
  readonly children: React.ReactNode;
}) {
  const gt = useGT();
  return (
    <div
      className="fixed inset-0 z-50 flex h-dvh w-screen flex-col justify-between overflow-hidden bg-[#07080B] text-[#F5F6FA]"
      style={{
        fontFamily: '"Inter Variable","Inter",-apple-system,BlinkMacSystemFont,sans-serif',
        backgroundImage:
          "radial-gradient(60% 55% at 24% 78%, rgba(255,138,61,0.26) 0%, rgba(7,8,11,0) 70%)",
      }}
    >
      <header
        className={cn(
          "flex items-center justify-between px-5 sm:px-10 lg:px-14",
          isElectron ? "pt-10 pb-2 sm:pt-11" : "pt-5 pb-2 sm:pt-7",
        )}
      >
        <div className="flex items-center gap-2 text-[15px] font-medium tracking-[-0.015em] sm:text-[17px]">
          <T3HeaderMark />
          <span>
            <T>Code</T>
          </span>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-[15px] font-medium tracking-[-0.015em] sm:text-[17px]">
            <T>
              Wrapped <Var>{WRAPPED_YEAR}</Var>
            </T>
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label={gt`Close Wrapped`}
            className="grid size-8 place-items-center rounded-full border border-white/15 bg-white/8 text-white transition-colors hover:bg-white/15"
          >
            <XIcon className="size-4" />
          </button>
        </div>
      </header>
      <div className="flex flex-1 flex-col justify-center px-5 sm:px-10 lg:px-14">{children}</div>
      <div className="h-8" />
    </div>
  );
}

function ScanningScreen({
  environments,
  onClose,
}: {
  readonly environments: readonly {
    readonly environmentId: string;
    readonly label: string;
    readonly isConnected: boolean;
    readonly isPending: boolean;
  }[];
  readonly onClose: () => void;
}) {
  return (
    <HorizonShell onClose={onClose}>
      <div className="max-w-2xl">
        <div className="flex items-center gap-2.5 font-mono text-xs tracking-[0.14em] text-[#FF8A3D] uppercase">
          <Loader2Icon className="size-3.5 animate-spin" />
          <span>
            <T>Gathering your year</T>
          </span>
        </div>
        <h1 className="mt-4 text-[clamp(2.4rem,7vw,5.5rem)] leading-[0.95] font-semibold tracking-[-0.048em]">
          <T>Scanning threads &amp; usage…</T>
        </h1>
        <p className="mt-4 text-base text-white/60 sm:text-xl">
          <T>Reading local orchestration history and provider token logs.</T>
        </p>
        {environments.length > 0 ? (
          <div className="mt-6 flex flex-wrap gap-2">
            {environments.map((env) => (
              <span
                key={env.environmentId}
                className="inline-flex items-center gap-2 rounded-full border border-white/12 bg-white/6 px-3 py-1 font-mono text-xs text-white/80"
              >
                <span
                  className="size-2 rounded-full"
                  style={{
                    backgroundColor: env.isConnected ? "#34D399" : "rgba(255,255,255,0.3)",
                  }}
                />
                {env.label}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </HorizonShell>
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
    <HorizonShell onClose={onClose}>
      <div className="max-w-2xl">
        <h1 className="text-[clamp(2.8rem,8vw,6rem)] leading-[0.94] font-semibold tracking-[-0.048em]">
          <span className="block">
            {offlineCount === 1 ? (
              <T>One machine</T>
            ) : (
              <T>
                <Var>{offlineCount}</Var> machines
              </T>
            )}
          </span>
          <span className="block text-[#FF8A3D]">
            <T>offline.</T>
          </span>
        </h1>
        <p className="mt-4 text-lg text-white/65 sm:text-2xl">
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
        </div>
      </div>
    </HorizonShell>
  );
}

function NoPromptsScreen({
  onNewThread,
  onClose,
}: {
  readonly onNewThread: () => void;
  readonly onClose: () => void;
}) {
  return (
    <HorizonShell onClose={onClose}>
      <div className="max-w-2xl">
        <h1 className="text-[clamp(2.8rem,8vw,6rem)] leading-[0.94] font-semibold tracking-[-0.048em]">
          <span className="block">
            <T>No prompts</T>
          </span>
          <span className="block text-[#FF8A3D]">
            <T>yet.</T>
          </span>
        </h1>
        <p className="mt-4 text-lg text-white/65 sm:text-2xl">
          <T>Start a thread to get going.</T>
        </p>
        <div className="mt-8">
          <Button size="lg" onClick={onNewThread}>
            <T>New thread</T>
          </Button>
        </div>
      </div>
    </HorizonShell>
  );
}

export function WrappedPage() {
  const navigate = useNavigate();
  const live = useWrapped(WRAPPED_YEAR, resolveLocalTimeZone());
  const [ignoredOffline, setIgnoredOffline] = useState(false);
  const [version, setVersion] = useState<WrappedVersion>(resolveInitialVersion);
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
  const hasOffline = totalCount > 1 && connectedCount < totalCount;

  if (hasOffline && !ignoredOffline) {
    return (
      <OfflineMachinesScreen
        readyCount={connectedCount}
        totalCount={totalCount}
        onContinue={() => setIgnoredOffline(true)}
        onRetry={() => setIgnoredOffline(false)}
        onClose={handleClose}
      />
    );
  }

  if (live.merged === null) {
    return <ScanningScreen environments={live.environments} onClose={handleClose} />;
  }

  const model = buildWrappedStoryModel(live.merged);
  if (model.isEmpty) {
    return <NoPromptsScreen onNewThread={handleClose} onClose={handleClose} />;
  }

  if (version === "gabriel") {
    return (
      <HorizonGabrielWrapped
        model={model}
        initialBeatIndex={beatIndex}
        hideMoney={hideMoney}
        setHideMoney={setHideMoney}
        onBeatChange={setBeatIndex}
        onSwitchVersion={setVersion}
        onClose={handleClose}
        onOpenUsage={handleOpenUsage}
      />
    );
  }

  return (
    <HorizonWrapped
      model={model}
      initialBeatIndex={beatIndex}
      hideMoney={hideMoney}
      setHideMoney={setHideMoney}
      onBeatChange={setBeatIndex}
      onSwitchVersion={setVersion}
      onClose={handleClose}
      onOpenUsage={handleOpenUsage}
    />
  );
}
