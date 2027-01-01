/* oxlint-disable shadcn/no-arbitrary-values, shadcn/no-unknown-classes -- the start page is a slide and shares the story's palette */

import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { toSystemLocaleTag } from "@t3tools/client-runtime/locales";
import { usageAccessPromptKey } from "@t3tools/client-runtime/state/usage-access";
import {
  connectableWrappedEnvironments,
  deduplicateWrappedEnvironments,
  type EnvironmentWrappedStatus,
} from "@t3tools/client-runtime/state/wrapped";
import { WRAPPED_MIN_PROMPTS, type WrappedReport } from "@t3tools/shared/wrappedReport";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { isElectron } from "~/env";
import { usePrimarySettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useRegionalLocale } from "~/i18n/I18nProvider";
import { isKeyForDialog } from "~/lib/openModal";
import { cn } from "~/lib/utils";
import { useRelayEnvironmentDiscovery } from "~/state/environments";
import { relayEnvironmentDiscovery } from "~/state/relay";
import { resolveHour12 } from "~/timestampFormat";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadTitlesRead } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWrapped } from "../../state/wrapped";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { T3_WORDMARK_PATH, T3_WORDMARK_VIEWBOX } from "../t3WordmarkPath";
import { Button } from "../ui/button";
import { ENDING } from "./slides";
import { cssVars } from "./stage";
import { StoryLocaleContext } from "./storyLocale";
import { WrappedStory } from "./WrappedStory";

const MARK_BOX = `${T3_WORDMARK_VIEWBOX.x} ${T3_WORDMARK_VIEWBOX.y} ${T3_WORDMARK_VIEWBOX.width} ${T3_WORDMARK_VIEWBOX.height}`;

const START_CSS = `
.wr-mark{animation:wrMark 720ms cubic-bezier(.22,1,.36,1) both}
.wr-mirror{animation:wrMirror 720ms cubic-bezier(.22,1,.36,1) both}
@keyframes wrMark{from{transform:translate3d(0,100%,0)}to{transform:translate3d(0,0,0)}}
@keyframes wrMirror{from{transform:translate3d(0,-100%,0) scaleY(-1)}to{transform:translate3d(0,0,0) scaleY(-1)}}
@media (prefers-reduced-motion:reduce){.wr-mark,.wr-mirror{animation-duration:1ms}}
`;

function Mark({ className }: { readonly className: string }) {
  return (
    <svg
      viewBox={MARK_BOX}
      preserveAspectRatio="xMinYMax meet"
      aria-hidden="true"
      className={cn("block h-[clamp(132px,33vh,420px)] w-auto max-w-full fill-current", className)}
    >
      <path d={T3_WORDMARK_PATH} />
    </svg>
  );
}

/** The first slide: a sentence, the T3 on its own reflection, and what to do next. */
function StartSlide({
  title,
  machines,
  actions,
}: {
  readonly title: ReactNode;
  readonly machines?: ReactNode;
  readonly actions: ReactNode;
}) {
  return (
    <div
      className="absolute inset-0 overflow-hidden px-[clamp(24px,4.4vw,88px)] font-sans"
      style={{
        background: ENDING.bg,
        color: ENDING.ink,
        ...cssVars({
          "--contrast-foreground": ENDING.ink,
          "--contrast-accent": "rgba(28,16,54,.1)",
          "--primary": ENDING.accent,
          "--contrast-primary-foreground": "#FFFFFF",
          "--primary-foreground": "#FFFFFF",
        }),
      }}
    >
      <style>{START_CSS}</style>
      <h1
        className={cn(
          "-ml-[0.03em] max-w-[11em] text-[clamp(40px,min(8.2vw,15vh),150px)] leading-none font-bold tracking-[-0.05em] text-balance",
          isElectron ? "pt-[clamp(54px,8vh,92px)]" : "pt-[clamp(34px,7vh,80px)]",
        )}
      >
        {title}
      </h1>
      <div className="absolute inset-x-0 bottom-[32vh] flex items-end justify-between gap-8 overflow-hidden px-[inherit]">
        <Mark className="wr-mark text-[#3B1A9E]" />
        <div className="hidden max-h-[36vh] overflow-y-auto pb-5 text-right sm:block">
          {machines}
        </div>
      </div>
      <div className="absolute inset-x-0 top-[68vh] bottom-0 overflow-hidden border-t-[3px] border-[#3B1A9E] bg-[#C6B1FA] px-[inherit]">
        <div className="mask-[linear-gradient(rgb(0_0_0/0.42),transparent_44%)] sm:mask-[linear-gradient(rgb(0_0_0/0.42),transparent_72%)]">
          <Mark className="wr-mirror text-[#3B1A9E]" />
        </div>
      </div>
      <div className="absolute inset-x-0 bottom-0 flex flex-col gap-4 px-[inherit] pb-[clamp(20px,4vh,44px)]">
        <div className="max-h-[24vh] overflow-y-auto sm:hidden">{machines}</div>
        {actions}
      </div>
    </div>
  );
}

function Machine({ env }: { readonly env: EnvironmentWrappedStatus }) {
  const gt = useGT();
  const note = {
    ready: null,
    loading: gt`reading…`,
    offline: gt`offline`,
    outdated: gt`update T3 Code there`,
    denied: gt`no access to its history`,
    failed: gt`could not be read`,
  }[env.status];
  return (
    <p className={cn("leading-snug font-semibold", note !== null && "opacity-65")}>
      {env.label}
      {note === null ? null : ` · ${note}`}
    </p>
  );
}

export function WrappedPage() {
  const navigateToMainApp = useNavigateToMainApp();
  const { resolvedTheme } = useTheme();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const storyLocale = toSystemLocaleTag(useRegionalLocale(), hour12 ? "h12" : "h23");
  // The story keeps the report it started with, and nothing follows the machines while it plays.
  const [playing, setPlaying] = useState<WrappedReport | null>(null);
  const [threadTitles, setThreadTitles] = useState<Readonly<Record<string, string>>>({});
  const close = () => void navigateToMainApp();

  return (
    <div className="fixed inset-0 z-50">
      {playing !== null && playing.prompts >= WRAPPED_MIN_PROMPTS ? (
        <StoryLocaleContext value={storyLocale}>
          <WrappedStory
            report={playing}
            threadTitles={threadTitles}
            appearance={resolvedTheme === "light" ? "light" : "dark"}
            onClose={close}
          />
        </StoryLocaleContext>
      ) : (
        <StartPage
          hasTried={playing !== null}
          onStart={setPlaying}
          onTitles={(titles) => setThreadTitles((known) => ({ ...known, ...titles }))}
          onClose={close}
        />
      )}
    </div>
  );
}

function StartPage({
  hasTried,
  onStart,
  onTitles,
  onClose: close,
}: {
  /** Start was pressed, and the report had too few prompts for a story. */
  readonly hasTried: boolean;
  readonly onStart: (report: WrappedReport) => void;
  readonly onTitles: (titles: Readonly<Record<string, string>>) => void;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const register = useAtomCommand(environmentCatalog.register, { reportFailure: false });
  const refresh = useAtomCommand(relayEnvironmentDiscovery.refresh, { reportFailure: false });
  const readTitles = useAtomCommand(threadTitlesRead, { reportFailure: false });
  const relay = useRelayEnvironmentDiscovery();
  const live = useWrapped();
  const [dismissedPrompts, setDismissedPrompts] = useState<ReadonlySet<string>>(() => new Set());
  const [connecting, setConnecting] = useState<ReadonlySet<EnvironmentId>>(() => new Set());

  const look = useEffectEvent(() => {
    if (!relay.refreshing && !relay.offline) void refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- look for the account's machines once, on opening
  useEffect(() => look(), []);

  const connect = async ({ environmentId, label }: RelayClientEnvironmentRecord) => {
    setConnecting((ids) => new Set([...ids, environmentId]));
    await register(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({ environmentId, label }),
      }),
    );
    setConnecting((ids) => new Set([...ids].filter((id) => id !== environmentId)));
  };
  const reconnect = () => {
    for (const { environmentId, status } of live.environments) {
      if (status !== "offline" && status !== "failed") continue;
      void retryNow(environmentId);
      if (status === "failed") {
        appAtomRegistry.refresh(serverEnvironment.wrappedHistory({ environmentId, input: {} }));
      }
    }
  };

  const machines = deduplicateWrappedEnvironments(live.environments);
  const addable = connectableWrappedEnvironments(live.environments, relay.environments.values());
  const isBusy =
    live.isPending || connecting.size > 0 || (machines.length === 0 && relay.refreshing);
  // Another computer can still bring enough, and there is no report while one is being read.
  const isTooFew = hasTried && live.report !== null && live.report.prompts < WRAPPED_MIN_PROMPTS;
  // A slower machine can bring its question after the first ones were answered or closed.
  const openPrompts = live.accessPrompts.filter(
    (prompt) => !dismissedPrompts.has(usageAccessPromptKey(prompt)),
  );
  const asksForUsage = openPrompts.length > 0;
  const canStart = !isBusy && !isTooFew && live.report !== null;
  const canRetry = machines.some(({ status }) => status === "offline" || status === "failed");
  // The report has no titles, so nothing that is made from it can show one.
  const nameThreads = ({ away, longestThread, workday }: WrappedReport) => {
    const shown = [
      ...(away?.spans ?? []),
      ...(longestThread ? [longestThread] : []),
      ...(workday?.threads ?? []),
    ];
    const threadIds = Array.from(new Set(shown.map(({ threadId }) => ThreadId.make(threadId))));
    if (threadIds.length === 0) return;
    for (const { environmentId, status } of live.environments) {
      if (status !== "ready" && status !== "loading") continue;
      void readTitles({ environmentId, input: { threadIds } }).then((titles) => {
        if (titles._tag === "Success") onTitles(titles.value);
      });
    }
  };
  const start = () => {
    if (!live.report) return;
    onStart(live.report);
    nameThreads(live.report);
  };

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.repeat) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    // An open dialog has its own Escape and Enter.
    if (asksForUsage || isKeyForDialog(event)) return;
    if (event.key === "Escape") close();
    else if (
      event.key === "Enter" &&
      canStart &&
      !live.isLoading &&
      !(event.target instanceof Element && event.target.closest("button"))
    ) {
      start();
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Enter and Escape work wherever focus is
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <StartSlide
        title={isTooFew ? <T>Not enough prompts.</T> : <T>Your year in T3 Code.</T>}
        machines={
          <>
            {machines.map((env) => (
              <Machine key={env.environmentId} env={env} />
            ))}
            {addable.map((env) => (
              <p key={env.environmentId} className="flex items-center gap-2 sm:justify-end">
                {env.label}
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={connecting.has(env.environmentId)}
                  onClick={() => void connect(env)}
                >
                  {connecting.has(env.environmentId) ? <T>Connecting…</T> : <T>Connect</T>}
                </Button>
              </p>
            ))}
          </>
        }
        actions={
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
            <div className="flex justify-between gap-2 max-sm:-mx-3.5">
              <Button size="lg" variant="ghost" onClick={close}>
                <T>Back</T>
              </Button>
              {canRetry && (canStart || isTooFew) ? (
                <Button size="lg" variant="ghost" onClick={reconnect}>
                  <T>Reconnect</T>
                </Button>
              ) : null}
              <Button
                size="lg"
                variant="ghost"
                onClick={() => void navigate({ to: "/settings/connections" })}
              >
                <T>Connect devices</T>
              </Button>
            </div>
            {isTooFew ? null : canRetry && !canStart && !isBusy ? (
              <Button size="lg" onClick={reconnect}>
                <T>Reconnect</T>
              </Button>
            ) : machines.length === 0 && addable.length > 0 ? (
              <Button
                size="lg"
                disabled={connecting.size > 0}
                onClick={() => addable.forEach((env) => void connect(env))}
              >
                <T>Connect all</T>
              </Button>
            ) : (
              <>
                {canStart && live.isLoading ? (
                  <Button size="lg" variant="ghost" onClick={start}>
                    <T>Start anyway</T>
                  </Button>
                ) : null}
                <Button size="lg" disabled={!canStart || live.isLoading} onClick={start}>
                  {isBusy || live.isLoading ? <T>Reading your year…</T> : <T>Start</T>}
                </Button>
              </>
            )}
          </div>
        }
      />
      {asksForUsage ? (
        <UsageAccessDialog
          prompts={openPrompts}
          onOpenChange={() =>
            setDismissedPrompts(
              (keys) => new Set([...keys, ...openPrompts.map(usageAccessPromptKey)]),
            )
          }
        />
      ) : null}
    </>
  );
}
