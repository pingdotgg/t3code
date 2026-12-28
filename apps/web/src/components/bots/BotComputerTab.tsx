import {
  BOT_COMPUTER_LEASE_HEARTBEAT_MS,
  type BotCodingRun,
  type BotComputerAudience,
  type BotComputerLeaseRef,
  type BotComputerState,
  type BotComputerStatusResponse,
} from "@t3tools/contracts/botComputers";
import { Link } from "@tanstack/react-router";
import { EyeIcon, EyeOffIcon, HandIcon, MonitorIcon, ShieldIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { T, Var, msg, useGT, useLocale, useMessages } from "gt-react";
import { useContext, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { useSplitViewStore } from "~/splitViewStore";
import { useServerConfigs } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { WorkspacePaneContext } from "../split/splitViewContext";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { BotCodingRunCard } from "./BotCodingRunCard";
import {
  availableComputerActions,
  computerProgress,
  controlHolder,
  heldLeaseStillValid,
  sameLease,
  screenCloseOutcome,
  screenUrl,
  sleepNeedsConfirmation,
  statusPollMs,
  type BotComputerActionTag,
  type ScreenCloseReason,
} from "./botComputer.logic";
import {
  BotComputerRequestError,
  makeBotComputerClient,
  type BotComputerClient,
} from "./botComputerClient";
import { BotComputerViewer, SCREEN_UNSUPPORTED } from "./BotComputerViewer";

const STATE_LABELS = {
  none: msg({ context: "bot computer state" })`No computer`,
  making: msg({ context: "bot computer state" })`Setting up`,
  asleep: msg({ context: "bot computer state" })`Asleep`,
  waking: msg({ context: "bot computer state" })`Waking up`,
  awake: msg({ context: "bot computer state" })`Awake`,
  enrollment_failed: msg({ context: "bot computer state" })`Setup failed`,
  unreachable: msg({ context: "bot computer state" })`Not answering`,
  disk_failed: msg({ context: "bot computer state" })`Disk problem`,
  deleting: msg({ context: "bot computer state" })`Deleting`,
  cleanup_failed: msg({ context: "bot computer state" })`Cleanup failed`,
} as const satisfies Record<BotComputerState, unknown>;

const STATE_DETAILS = {
  none: msg`This bot has no computer yet. Make one to let it use apps and open pull requests.`,
  making: msg`Creating the computer in Google Cloud. This takes a few minutes.`,
  asleep: msg`Asleep to save cost. Its disk and files are kept. Wake it to use it.`,
  waking: msg`Starting the computer. Its disk and files are kept.`,
  awake: msg`Running. It goes to sleep after 30 minutes with no one watching and no work.`,
  enrollment_failed: msg`The computer started but never checked in. Restart it, or ask an admin to rebuild it.`,
  unreachable: msg`The computer stopped answering. Its disk is safe. Try waking or restarting it.`,
  disk_failed: msg`The computer's disk has a problem. An admin can rebuild it.`,
  deleting: msg`Deleting the computer and its disk.`,
  cleanup_failed: msg`Google Cloud did not confirm the delete. Nothing new is made until a retry succeeds.`,
} as const satisfies Record<BotComputerState, unknown>;

const STATE_VARIANTS = {
  none: "outline",
  making: "info",
  asleep: "secondary",
  waking: "info",
  awake: "success",
  enrollment_failed: "error",
  unreachable: "warning",
  disk_failed: "error",
  deleting: "info",
  cleanup_failed: "error",
} as const satisfies Record<BotComputerState, string>;

const ACTION_LABELS = {
  make: msg({ context: "bot computer action" })`Make computer`,
  wake: msg({ context: "bot computer action" })`Wake`,
  sleep: msg({ context: "bot computer action" })`Put to sleep`,
  restart: msg({ context: "bot computer action" })`Restart`,
  retryCleanup: msg({ context: "bot computer action" })`Retry cleanup`,
  rebuild: msg({ context: "bot computer action" })`Rebuild…`,
  delete: msg({ context: "bot computer action" })`Delete computer…`,
} as const satisfies Record<BotComputerActionTag, unknown>;

const AUDIENCE_LABELS = {
  owners: msg({ context: "who may watch a bot computer" })`the bot's owners`,
  people: msg({ context: "who may watch a bot computer" })`named people`,
  users: msg({ context: "who may watch a bot computer" })`everyone in your org`,
} as const satisfies Record<BotComputerAudience["who"], unknown>;

type StreamNotice = ScreenCloseReason | "unsupported" | "movedToAnotherPane";

const STREAM_NOTICES = {
  interrupted: msg`The screen stream kept dropping. Try watching again.`,
  sessionExpired: msg`Your TruSphere sign-in expired. Sign in again to watch.`,
  permissionRevoked: msg`You can no longer watch this computer.`,
  computerDeleted: msg`This computer was deleted.`,
  leaseEnded: msg`Your control ended. You're watching read-only.`,
  wentToSleep: msg`The computer went to sleep.`,
  privateSetup: msg`Someone is in private setup. Try again when they finish.`,
  closed: msg`The screen closed.`,
  unsupported: msg`TruSphere's screen stream doesn't match this version of The Hub.`,
  movedToAnotherPane: msg`Stream moved to another pane.`,
} as const satisfies Record<StreamNotice, unknown>;

const isRequestError = Schema.is(BotComputerRequestError);

/** Polls status and coding runs; only the newest request may report, so a slow one never wins. */
function pollComputer(
  client: BotComputerClient,
  on: {
    readonly status: (response: BotComputerStatusResponse) => void;
    readonly error: (error: BotComputerRequestError) => void;
    readonly runs: (runs: ReadonlyArray<BotCodingRun> | null) => void;
  },
) {
  let stopped = false;
  let latest = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = (request: number) => !stopped && request === latest;
  const tick = async () => {
    latest += 1;
    const request = latest;
    clearTimeout(timer);
    let next = statusPollMs(null);
    if (!document.hidden) {
      try {
        const response = await client.status();
        if (!current(request)) return;
        on.status(response);
        next = statusPollMs(response.status.state);
      } catch (error) {
        if (!current(request)) return;
        on.error(
          isRequestError(error)
            ? error
            : new BotComputerRequestError({ kind: "failed", message: String(error) }),
        );
      }
      const runs = await client.codingRuns().catch(() => null);
      if (!current(request)) return;
      on.runs(runs);
    }
    timer = setTimeout(() => void tick(), next);
  };
  void tick();
  return {
    refresh: () => void tick(),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

function useTruSphereUrl(): string {
  const primary = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  return primary === null ? "" : (serverConfigs.get(primary)?.settings.teamRelayTruSphereUrl ?? "");
}

/** `/bots/trusphere/:botId/computer`, until the Bot Hub's Computer tab hosts the same panel. */
export function BotComputerPage({
  trusphereBotId,
  embedded = false,
}: {
  readonly trusphereBotId: string;
  readonly embedded?: boolean;
}) {
  const gt = useGT();
  return (
    <>
      {!embedded ? (
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Bots breadcrumb`}>
            <WorkspaceBreadcrumbItem>
              <Link to="/bots" className="hover:text-foreground">
                <T>Bots</T>
              </Link>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Computer</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
      ) : null}
      <div className="topbar-scroll-fade flex-1 overflow-y-auto">
        <WorkspacePageContainer>
          <BotComputerTab trusphereBotId={trusphereBotId} />
        </WorkspacePageContainer>
      </div>
    </>
  );
}

/**
 * A TruSphere-hosted bot's Google Cloud computer: status and lifecycle, an opt-in screen, a
 * control lease and coding runs. Nothing streams until the user picks Watch or Take control.
 */
function BotComputerTab({ trusphereBotId }: { readonly trusphereBotId: string }) {
  const truSphereUrl = useTruSphereUrl();
  if (truSphereUrl === "") {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MonitorIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>Connect TruSphere to use this computer</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>
              Bot computers run on TruSphere. Add your TruSphere address in{" "}
              <Link to="/settings/messaging" className="underline">
                Settings → Messaging
              </Link>
              .
            </T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <BotComputerPanel
      key={`${truSphereUrl}|${trusphereBotId}`}
      truSphereUrl={truSphereUrl}
      trusphereBotId={trusphereBotId}
    />
  );
}

function BotComputerPanel({
  truSphereUrl,
  trusphereBotId,
}: {
  readonly truSphereUrl: string;
  readonly trusphereBotId: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const pane = useContext(WorkspacePaneContext);
  const fallbackStreamId = useId();
  const streamOwnerId = pane?.paneId ?? `bot-computer:${fallbackStreamId}`;
  const activeNoVncPaneId = useSplitViewStore((state) => state.activeNoVncPaneId);
  const client = makeBotComputerClient(truSphereUrl, trusphereBotId);

  const [snapshot, setSnapshot] = useState<BotComputerStatusResponse | null>(null);
  const [loadError, setLoadError] = useState<BotComputerRequestError | null>(null);
  /** Null when TruSphere has no coding-run list yet. */
  const [runs, setRuns] = useState<ReadonlyArray<BotCodingRun> | null>(null);
  const [watching, setWatching] = useState(false);
  const [held, setHeldState] = useState<BotComputerLeaseRef | null>(null);
  const heldRef = useRef<BotComputerLeaseRef | null>(null);
  const [streamAttempt, setStreamAttempt] = useState(0);
  const [notice, setNotice] = useState<StreamNotice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [destroying, setDestroying] = useState<"rebuild" | "delete" | null>(null);
  const refreshRef = useRef<() => void>(() => {});
  const backoffTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setHeld = (lease: BotComputerLeaseRef | null) => {
    heldRef.current = lease;
    setHeldState(lease);
  };
  const refresh = () => refreshRef.current();

  const applyStatus = useEffectEvent((next: BotComputerStatusResponse) => {
    setSnapshot(next);
    setLoadError(null);
    const current = heldRef.current;
    if (current !== null && !heldLeaseStillValid(next.status.lease, current)) {
      setHeld(null);
      setNotice("leaseEnded");
    }
    if (!next.rights.watch || next.status.state !== "awake") setWatching(false);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls TruSphere, faster mid-change, paused while the page is hidden
  useEffect(() => {
    const poller = pollComputer(makeBotComputerClient(truSphereUrl, trusphereBotId), {
      status: applyStatus,
      error: setLoadError,
      runs: setRuns,
    });
    refreshRef.current = poller.refresh;
    return poller.stop;
  }, [truSphereUrl, trusphereBotId, refreshRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- renews the TruSphere control lease while held
  useEffect(() => {
    if (held === null) return;
    const client = makeBotComputerClient(truSphereUrl, trusphereBotId);
    const interval = setInterval(() => {
      client.beat(held).catch(() => {
        const current = heldRef.current;
        if (current !== null && sameLease(current, held)) {
          heldRef.current = null;
          setHeldState(null);
          setNotice("leaseEnded");
        }
      });
    }, BOT_COMPUTER_LEASE_HEARTBEAT_MS);
    return () => clearInterval(interval);
  }, [truSphereUrl, trusphereBotId, held]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands control back, releases noVNC claim, and cancels reconnects when the tab goes away
  useEffect(
    () => () => {
      if (backoffTimer.current !== null) clearTimeout(backoffTimer.current);
      if (useSplitViewStore.getState().activeNoVncPaneId === streamOwnerId) {
        useSplitViewStore.getState().claimNoVncStream(null);
      }
      const lease = heldRef.current;
      if (lease === null) return;
      void makeBotComputerClient(truSphereUrl, trusphereBotId)
        .handBack(lease)
        .catch(() => undefined);
    },
    [truSphereUrl, trusphereBotId, streamOwnerId],
  );

  const stopWatching = useEffectEvent(() => {
    setWatching(false);
    if (useSplitViewStore.getState().activeNoVncPaneId === streamOwnerId) {
      useSplitViewStore.getState().claimNoVncStream(null);
    }
    const lease = heldRef.current;
    if (lease !== null) {
      setHeld(null);
      void client.handBack(lease).catch(() => undefined);
    }
  });

  const streamClaimedElsewhere =
    watching && activeNoVncPaneId !== null && activeNoVncPaneId !== streamOwnerId;
  const effectiveWatching = watching && !streamClaimedElsewhere;
  const effectiveNotice: StreamNotice | null = streamClaimedElsewhere
    ? "movedToAnotherPane"
    : notice;

  // Release any held control lease externally when another pane claims the single noVNC stream.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the remote TruSphere control lease when another pane takes over the single noVNC stream
  useEffect(() => {
    if (!streamClaimedElsewhere) return;
    const lease = heldRef.current;
    if (lease === null) return;
    heldRef.current = null;
    void makeBotComputerClient(truSphereUrl, trusphereBotId)
      .handBack(lease)
      .catch(() => undefined);
  }, [streamClaimedElsewhere, truSphereUrl, trusphereBotId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a hidden page must not keep streaming the screen
  useEffect(() => {
    if (!watching) return;
    const onVisibility = () => {
      if (document.hidden) stopWatching();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [watching]);

  const failed = (title: string, error: unknown) =>
    toastManager.add({
      type: "error",
      title,
      description:
        isRequestError(error) && error.kind === "conflict"
          ? gt`Someone else is using the computer right now.`
          : error instanceof Error
            ? error.message
            : gt`The request failed.`,
    });

  const settle = () => {
    setBusy(null);
    refresh();
  };

  const runAction = async (action: BotComputerActionTag) => {
    if (action === "rebuild" || action === "delete") {
      setDestroying(action);
      return;
    }
    let force = false;
    if (action === "sleep" && snapshot !== null && sleepNeedsConfirmation(snapshot.status)) {
      const text = gt`A coding run is still going. Putting the computer to sleep stops it. Sleep anyway?`;
      const confirmed =
        (await requestConfirmDialog(text, { variant: "destructive" })) ?? window.confirm(text);
      if (!confirmed) return;
      force = true;
    }
    setBusy(action);
    await client
      .act(action === "sleep" ? { _tag: "sleep", force } : { _tag: action })
      .catch((error: unknown) => failed(gt`That didn't work`, error))
      .finally(settle);
  };

  const takeControl = (force: boolean) => {
    setBusy("control");
    void client
      .takeControl(force ? { force: true } : {})
      .then(
        (lease) => {
          setHeld(lease);
          setNotice(null);
          useSplitViewStore.getState().claimNoVncStream(streamOwnerId);
          setWatching(true);
        },
        (error: unknown) => failed(gt`Could not take control`, error),
      )
      .finally(settle);
  };

  const handBack = () => {
    const lease = heldRef.current;
    if (lease === null) return;
    setBusy("control");
    setHeld(null);
    // A failed release still ends within 30s on its own; input has already stopped here.
    void client
      .handBack(lease)
      .catch(() => undefined)
      .finally(settle);
  };

  const setPrivateSetup = (enabled: boolean) => {
    const lease = heldRef.current;
    if (lease === null) return;
    setBusy("private");
    void client
      .setPrivateSetup(lease, enabled)
      .catch((error: unknown) => failed(gt`Could not change private setup`, error))
      .finally(settle);
  };

  const cancelRun = (runId: string) => {
    setBusy(`run:${runId}`);
    void client
      .cancelCodingRun(runId)
      .catch((error: unknown) => failed(gt`Could not cancel the run`, error))
      .finally(settle);
  };

  const onScreenEnd = (code: number) => {
    if (code === SCREEN_UNSUPPORTED) {
      stopWatching();
      setNotice("unsupported");
      return;
    }
    const outcome = screenCloseOutcome(code, streamAttempt);
    if (outcome.next === "backoff") {
      backoffTimer.current = setTimeout(() => setStreamAttempt((n) => n + 1), outcome.delayMs);
      return;
    }
    if (outcome.next === "recheckThenView") {
      setHeld(null);
      setNotice(outcome.reason);
      setStreamAttempt((n) => n + 1);
      refresh();
      return;
    }
    stopWatching();
    setNotice(outcome.reason);
    refresh();
  };

  if (snapshot === null) {
    if (loadError === null) {
      return (
        <div className="flex items-center gap-2 p-4 text-muted-foreground text-sm">
          <Spinner size="sm" />
          <T>Loading computer…</T>
        </div>
      );
    }
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MonitorIcon />
          </EmptyMedia>
          <EmptyTitle>
            {loadError.kind === "unauthorized" ? (
              <T>Sign in to TruSphere to see this computer</T>
            ) : loadError.kind === "forbidden" || loadError.kind === "notFound" ? (
              <T>You can't see this bot's computer</T>
            ) : (
              <T>Couldn't load the computer</T>
            )}
          </EmptyTitle>
          <EmptyDescription>{loadError.message}</EmptyDescription>
        </EmptyHeader>
        <Button variant="outline" onClick={refresh}>
          <T>Try again</T>
        </Button>
      </Empty>
    );
  }

  const { status, rights } = snapshot;
  const progress = computerProgress(status.state);
  const actions = availableComputerActions(status.state, rights);
  const holder = controlHolder(status.lease, held);
  const awake = status.state === "awake";
  const lastUsed =
    status.lastUsedAt === null
      ? null
      : new Date(status.lastUsedAt).toLocaleString(locale, {
          dateStyle: "medium",
          timeStyle: "short",
        });

  return (
    <div className="flex flex-col gap-6 p-4">
      <section className="flex flex-col gap-3" aria-labelledby="bot-computer-status">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="bot-computer-status" className="font-semibold text-base">
            <T>Computer</T>
          </h2>
          <Badge variant={STATE_VARIANTS[status.state]}>
            {progress !== null && <Spinner size="xs" className="me-1" />}
            {messages(STATE_LABELS[status.state])}
          </Badge>
          {progress !== null && (
            <span className="text-muted-foreground text-xs">
              {gt`Step ${{ step: progress.step }} of ${{ total: progress.of }}`}
            </span>
          )}
        </div>
        <p className="text-muted-foreground text-sm">{messages(STATE_DETAILS[status.state])}</p>
        {status.error !== null && (
          <p className="text-destructive-foreground text-sm">{status.error}</p>
        )}
        {(status.gcpZone !== null || lastUsed !== null) && (
          <p className="text-muted-foreground text-xs">
            {status.gcpZone !== null && gt`Google Cloud zone ${{ zone: status.gcpZone }}`}
            {status.gcpZone !== null && lastUsed !== null && " · "}
            {lastUsed !== null && gt`Last used ${{ when: lastUsed }}`}
          </p>
        )}
        {actions.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {actions.map((action) => (
              <Button
                key={action}
                size="sm"
                variant={
                  action === "make" || action === "wake"
                    ? "default"
                    : action === "rebuild" || action === "delete"
                      ? "destructive-outline"
                      : "outline"
                }
                disabled={busy !== null}
                onClick={() => void runAction(action)}
              >
                {busy === action && <Spinner size="sm" />}
                {messages(ACTION_LABELS[action])}
              </Button>
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="bot-computer-screen">
        <h2 id="bot-computer-screen" className="font-semibold text-base">
          <T>Screen</T>
        </h2>
        {awake && (
          <ControlBanner
            holder={holder}
            canControl={rights.control}
            canForce={rights.rebuildOrDelete}
            busy={busy}
            onTake={takeControl}
            onHandBack={handBack}
            onPrivateSetup={setPrivateSetup}
          />
        )}
        {effectiveNotice !== null && (
          <p className="text-muted-foreground text-sm" role="status">
            {messages(STREAM_NOTICES[effectiveNotice])}
          </p>
        )}
        {!awake ? (
          <div className="flex aspect-video w-full items-center justify-center rounded-lg border border-dashed p-6 text-center text-muted-foreground text-sm">
            <T>The screen is available while the computer is awake.</T>
          </div>
        ) : effectiveWatching ? (
          <>
            <BotComputerViewer
              key={`${screenUrl(truSphereUrl, trusphereBotId, held)}#${streamAttempt}`}
              url={screenUrl(truSphereUrl, trusphereBotId, held)}
              controlling={held !== null}
              onHello={() => {
                setStreamAttempt(0);
                setNotice(null);
              }}
              onEnd={onScreenEnd}
            />
            <div>
              <Button size="sm" variant="outline" onClick={stopWatching}>
                <EyeOffIcon />
                <T>Stop watching</T>
              </Button>
            </div>
          </>
        ) : (
          <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-lg border bg-muted/40 p-6 text-center">
            <EyeOffIcon className="size-6 text-muted-foreground" />
            <p className="max-w-sm text-muted-foreground text-sm">
              <T>The screen stays hidden until you choose to watch. Nothing is recorded.</T>
            </p>
            {rights.watch && (
              <Button
                size="sm"
                onClick={() => {
                  setNotice(null);
                  useSplitViewStore.getState().claimNoVncStream(streamOwnerId);
                  setWatching(true);
                }}
              >
                <EyeIcon />
                {effectiveNotice === "movedToAnotherPane" ? <T>Watch here</T> : <T>Watch screen</T>}
              </Button>
            )}
          </div>
        )}
        {status.activeViewers.length > 0 && (
          <p className="text-muted-foreground text-xs">
            {gt`Watching now: ${{ names: status.activeViewers.map((viewer) => viewer.displayName).join(", ") }}`}
          </p>
        )}
        {status.access !== undefined && (
          <p className="flex items-start gap-1.5 text-muted-foreground text-xs">
            <ShieldIcon className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {gt`Who can watch: ${{ watch: messages(AUDIENCE_LABELS[status.access.watch.who]) }}. Who can take control: ${{ control: messages(AUDIENCE_LABELS[status.access.control.who]) }}.`}{" "}
              {status.access.adminOverrideDisclosed && (
                <T>Org admins can always watch and take over.</T>
              )}
            </span>
          </p>
        )}
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="bot-computer-runs">
        <h2 id="bot-computer-runs" className="font-semibold text-base">
          <T>Coding runs</T>
        </h2>
        {runs === null ? (
          <p className="text-muted-foreground text-sm">
            <T>Coding runs will show here once TruSphere supports them.</T>
          </p>
        ) : runs.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            <T>No coding runs yet. Ask the bot to fix something and it opens a pull request.</T>
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {runs.map((run) => (
              <BotCodingRunCard
                key={run.runId}
                run={run}
                cancelling={busy === `run:${run.runId}`}
                {...(rights.control ? { onCancel: () => cancelRun(run.runId) } : {})}
              />
            ))}
          </div>
        )}
      </section>

      <DestroyComputerDialog
        kind={destroying}
        botName={snapshot.botName}
        onClose={() => setDestroying(null)}
        onConfirm={(kind, confirmName) =>
          client.act({ _tag: kind, confirmName }).then(
            () => {
              setDestroying(null);
              stopWatching();
              refresh();
            },
            (error: unknown) => {
              failed(gt`That didn't work`, error);
              refresh();
            },
          )
        }
      />
    </div>
  );
}

function ControlBanner({
  holder,
  canControl,
  canForce,
  busy,
  onTake,
  onHandBack,
  onPrivateSetup,
}: {
  readonly holder: ReturnType<typeof controlHolder>;
  readonly canControl: boolean;
  readonly canForce: boolean;
  readonly busy: string | null;
  readonly onTake: (force: boolean) => void;
  readonly onHandBack: () => void;
  readonly onPrivateSetup: (enabled: boolean) => void;
}) {
  const gt = useGT();
  const pending = busy === "control";
  if (holder.kind === "you") {
    return (
      <div className="flex flex-col gap-2 rounded-lg border border-info/40 bg-info/8 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-2 font-medium text-sm">
            <HandIcon className="size-4" />
            <T>You're in control. The bot's mouse and keyboard are paused.</T>
          </span>
          <Button size="sm" disabled={pending} onClick={onHandBack}>
            {pending && <Spinner size="sm" />}
            <T>Hand back to the bot</T>
          </Button>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={holder.privateSetup}
            disabled={busy === "private"}
            onCheckedChange={(checked) => onPrivateSetup(checked)}
          />
          <T>Private setup: hide the screen from everyone else while you sign in to things</T>
        </label>
        {holder.privateSetup && (
          <p className="text-muted-foreground text-xs">
            <T>
              Sign out of any personal accounts before you hand back or turn this off; the bot keeps
              whatever is signed in.
            </T>
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
      <span className="text-sm">
        {holder.kind === "bot"
          ? gt`The bot is in control.`
          : holder.privateSetup
            ? gt`${{ name: holder.name }} is in control, in private setup.`
            : gt`${{ name: holder.name }} is in control.`}
      </span>
      {holder.kind === "bot" && canControl && (
        <Button size="sm" variant="outline" disabled={pending} onClick={() => onTake(false)}>
          {pending && <Spinner size="sm" />}
          <HandIcon />
          <T>Take control</T>
        </Button>
      )}
      {holder.kind === "person" && canForce && (
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={pending}
          onClick={() => onTake(true)}
        >
          {pending && <Spinner size="sm" />}
          <T>Take over as admin</T>
        </Button>
      )}
    </div>
  );
}

function DestroyComputerDialog({
  kind,
  botName,
  onClose,
  onConfirm,
}: {
  readonly kind: "rebuild" | "delete" | null;
  readonly botName: string;
  readonly onClose: () => void;
  readonly onConfirm: (kind: "rebuild" | "delete", confirmName: string) => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const matches = typed.trim() === botName;
  return (
    <AlertDialog
      open={kind !== null}
      onOpenChange={(open) => {
        if (!open && !pending) {
          setTyped("");
          onClose();
        }
      }}
    >
      {kind !== null && (
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {kind === "rebuild" ? <T>Rebuild this computer?</T> : <T>Delete this computer?</T>}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {kind === "rebuild" ? (
                <T>
                  This erases the computer's disk and saved sign-ins, stops any coding runs and ends
                  anyone's control, then makes a fresh computer.
                </T>
              ) : (
                <T>
                  This erases the computer's disk and saved sign-ins, stops any coding runs and ends
                  anyone's control. The bot keeps working without a computer.
                </T>
              )}
            </AlertDialogDescription>
            <label className="mt-2 flex flex-col gap-1.5 text-sm">
              <T>
                Type{" "}
                <strong>
                  <Var>{botName}</Var>
                </strong>{" "}
                to confirm.
              </T>
              <Input value={typed} onChange={(event) => setTyped(event.target.value)} />
            </label>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={pending}
              render={<Button variant="outline" disabled={pending} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!matches || pending}
              onClick={() => {
                setPending(true);
                void onConfirm(kind, typed.trim()).finally(() => {
                  setPending(false);
                  setTyped("");
                });
              }}
            >
              {pending && <Spinner size="sm" />}
              {kind === "rebuild" ? <T>Rebuild</T> : <T>Delete</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      )}
    </AlertDialog>
  );
}
