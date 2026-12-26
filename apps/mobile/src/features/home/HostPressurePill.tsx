import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  hideHostPressure,
  hostPressureExplanation,
  hostPressureSummary,
  hostPressureTitle,
  macOSMemoryMessage,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  askThreadToMove,
  hostPressureMoveRequest,
} from "@t3tools/client-runtime/host-pressure-relief";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  hostReportsMoveBlockers,
  threadCanBeAskedToMove,
  threadCanMoveNow,
} from "@t3tools/client-runtime/state/peerLinks";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_PRESSURE_KINDS,
  hostPressureRanking,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { createContext, type ReactNode, use, useState } from "react";
import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Toast } from "../../components/ui/Toast";
import { useNowMinuteMs } from "../../lib/clock";
import { uuidv4 } from "../../lib/uuid";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { useCanMoveThreads } from "../../state/threadHandoff";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { hostPressureAgentUsage } from "./hostPressureAgentUsage";

export type OpenThread = (target: {
  readonly environmentId: string;
  readonly threadId: string;
}) => void;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Severe kinds this device has not hidden, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly canForceStop: boolean;
  readonly canMove: boolean;
};

// Leaving the warning for another screen collapses it, as opening a thread does.
const CollapseWarning = createContext<() => void>(() => {});

/**
 * One pill however many machines are strained. It expands in place to explain and offer hide
 * options; swiping it away hides it until the problem clears.
 */
export function HostPressurePill(props: {
  readonly onOpenThread: OpenThread;
  readonly onCollapsedHeightChange: (height: number) => void;
  /** Shown while no machine is strained. */
  readonly fallback: ReactNode;
}) {
  const m = useMessages();
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const now = useNowMinuteMs();
  const [expanded, setExpanded] = useState(false);
  // Until preferences load it is unknown what was hidden, so nothing shows rather than flashing.
  const dismissals = AsyncResult.isSuccess(preferences)
    ? (preferences.value.hostPressureDismissals ?? [])
    : null;
  const strained =
    dismissals === null
      ? []
      : [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
          const pressure = config.hostPressure;
          // A disconnected machine's last sample is stale, not a current warning.
          const connected = presentations.get(environmentId)?.connection.phase === "connected";
          if (!connected || pressure === undefined) return [];
          const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
          return kinds.length > 0
            ? [
                {
                  environmentId,
                  label: config.environment.label,
                  pressure,
                  kinds,
                  canForceStop: config.environment.capabilities.threadForceStop === true,
                  canMove: hostReportsMoveBlockers(config),
                },
              ]
            : [];
        });
  if (strained.length === 0) return props.fallback;
  const only = strained.length === 1 ? strained[0]! : null;
  const title = m(
    only === null ? hostPressureSummary(strained) : hostPressureTitle(only.kinds[0]!, only.label),
  );
  const canHideUntilClear = canHideHostPressureUntilClear(strained);
  const hide = (choice: HostPressureHide) => {
    setExpanded(false);
    void savePreferences({
      transform: (current) => ({
        hostPressureDismissals: hideHostPressure(
          current.hostPressureDismissals ?? [],
          strained,
          choice,
          Date.now(),
        ),
      }),
    });
  };
  return (
    <Toast
      // A swipe leaves the toast parked off screen until the hide saves; other warnings start afresh.
      key={strained.map((entry) => `${entry.environmentId}:${entry.kinds.join()}`).join(" ")}
      message={title}
      tone="warning"
      singleLine
      dismissMode="swipe"
      onDismiss={() => hide(canHideUntilClear ? "untilClear" : "hour")}
      expanded={expanded}
      onExpandedChange={setExpanded}
      onCollapsedHeightChange={props.onCollapsedHeightChange}
    >
      <CollapseWarning value={() => setExpanded(false)}>
        <Details
          strained={strained}
          machineName={only?.label ?? null}
          canHideUntilClear={canHideUntilClear}
          onHide={hide}
          onOpenThread={(target) => {
            setExpanded(false);
            props.onOpenThread(target);
          }}
        />
      </CollapseWarning>
    </Toast>
  );
}

function Details(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly machineName: string | null;
  readonly canHideUntilClear: boolean;
  readonly onHide: (choice: HostPressureHide) => void;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const { height } = useWindowDimensions();
  const only = props.strained.length === 1 ? props.strained[0]! : null;
  return (
    <View className="gap-3">
      {/* Several machines can outgrow the screen; the pill stays clear of the header. */}
      <ScrollView style={{ maxHeight: height * 0.45 }} contentContainerClassName="gap-3">
        {only === null ? (
          <MachinesDetails strained={props.strained} onOpenThread={props.onOpenThread} />
        ) : (
          <SingleMachineDetails
            entry={only}
            machineName={props.machineName}
            onOpenThread={props.onOpenThread}
          />
        )}
      </ScrollView>
      <AppText textRole="footnote" className="text-foreground-muted">
        {gt`Dismiss notice`}
      </AppText>
      <View className="-mt-1 flex-row flex-wrap gap-x-5 gap-y-2">
        {props.canHideUntilClear ? (
          <HideOption label={gt`Until it clears`} onPress={() => props.onHide("untilClear")} />
        ) : null}
        <HideOption label={gt`1 hour`} onPress={() => props.onHide("hour")} />
        <HideOption label={gt`Tomorrow`} onPress={() => props.onHide("tomorrow")} />
      </View>
    </View>
  );
}

/** Text actions, so all three fit on one line in a phone-width pill. */
function HideOption(props: { readonly label: string; readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      hitSlop={12}
      onPress={props.onPress}
      className="active:opacity-70"
    >
      <AppText textRole="footnote" className="font-t3-medium text-primary-text">
        {props.label}
      </AppText>
    </Pressable>
  );
}

function SingleMachineDetails(props: {
  readonly entry: Strained;
  readonly machineName: string | null;
  readonly onOpenThread: OpenThread;
}) {
  const m = useMessages();
  const { pressure } = props.entry;
  return (
    <>
      {props.entry.kinds.map((kind) => (
        <View key={kind} className="gap-1">
          {props.entry.kinds.length > 1 ? (
            <AppText textRole="footnote" className="font-t3-medium text-foreground">
              {m(hostPressureTitle(kind, props.machineName))}
            </AppText>
          ) : null}
          <AppText textRole="footnote" className="text-foreground-muted">
            {m(hostPressureExplanation(kind, pressure, formatBytes))}
          </AppText>
        </View>
      ))}
      <AgentRows entry={props.entry} onOpenThread={props.onOpenThread} />
    </>
  );
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly onOpenThread: OpenThread;
}) {
  const m = useMessages();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      {kinds.map((kind) => (
        <View key={kind} className="gap-1">
          {kinds.length > 1 ? (
            <AppText textRole="footnote" className="text-foreground">
              {m(hostPressureTitle(kind, null))}
            </AppText>
          ) : null}
          <AppText textRole="footnote" className="text-foreground-muted">
            {m(hostPressureExplanation(kind, null, formatBytes))}
          </AppText>
        </View>
      ))}
      {props.strained.map((entry) => (
        <View key={entry.environmentId} className="gap-2 border-t border-border pt-2">
          <View className="gap-0.5">
            <AppText textRole="footnote" className="font-t3-medium text-foreground">
              {entry.label}
            </AppText>
            {kinds.length > 1 ? (
              <AppText textRole="caption" className="text-foreground-muted">
                {entry.kinds.map((kind) => m(hostPressureTitle(kind, null))).join(" · ")}
              </AppText>
            ) : null}
          </View>
          {entry.kinds.includes("memory") && entry.pressure.macOSMemory ? (
            <AppText textRole="footnote" className="text-foreground-muted">
              {m(macOSMemoryMessage(entry.pressure.macOSMemory, formatBytes))}
            </AppText>
          ) : null}
          <AgentRows entry={entry} onOpenThread={props.onOpenThread} />
        </View>
      ))}
    </>
  );
}

function AgentRows(props: { readonly entry: Strained; readonly onOpenThread: OpenThread }) {
  const rankedBy = hostPressureRanking(props.entry.pressure);
  return props.entry.pressure.heaviestAgents.map((agent, index) => (
    <HostPressureAgentRow
      key={agent.threadId ?? `${agent.agent}:${index}`}
      environmentId={props.entry.environmentId}
      agent={agent}
      rankedBy={rankedBy}
      canForceStop={props.entry.canForceStop}
      canMove={props.entry.canMove}
      onOpenThread={props.onOpenThread}
    />
  ));
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
  readonly canForceStop: boolean;
  readonly canMove: boolean;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const collapseWarning = use(CollapseWarning);
  const threadId = props.agent.threadId;
  const thread = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(props.environmentId, threadId),
  );
  const permitted = useAtomValue(
    orchestrationEnvironment.forceStopThread.permissionAtom(props.environmentId),
  );
  const forceStopThread = useAtomCommand(orchestrationEnvironment.forceStopThread, {
    reportFailure: false,
  });
  const [stopping, setStopping] = useState(false);
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const movesThreads = useCanMoveThreads(props.environmentId);
  const canMove = movesThreads && props.canMove && thread !== null && threadCanMoveNow(thread);
  // Listing links asks every linked machine whether it answers, so only a thread that may be asked reads them.
  const askable = movesThreads && thread !== null && threadCanBeAskedToMove(thread);
  const links = useEnvironmentQuery(
    askable ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} }) : null,
  ).data?.links;
  const moveRequest =
    askable && threadId !== null
      ? hostPressureMoveRequest({
          environmentId: props.environmentId,
          threadId,
          thread,
          configs,
          links,
          pressureOf: (id) => configs.get(id)?.hostPressure,
          connectionPhase: (id) => presentations.get(id)?.connection.phase,
        })
      : null;
  const name =
    thread?.title ??
    (threadId === null ? gt`${{ agent: props.agent.agent }} (shared)` : props.agent.agent);
  const usage = hostPressureAgentUsage(gt, props.agent, props.rankedBy);
  const forceStop = async (target: NonNullable<typeof threadId>, runId: RunId | null) => {
    setStopping(true);
    const result = await forceStopThread({
      environmentId: props.environmentId,
      input: runId === null ? { threadId: target } : { threadId: target, runId },
    });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(gt`Could not force stop the agent`);
    }
  };
  return (
    <View>
      <View className="flex-row items-center gap-3">
        <Pressable
          accessibilityRole={threadId === null ? undefined : "link"}
          disabled={threadId === null}
          onPress={() =>
            threadId === null
              ? undefined
              : props.onOpenThread({ environmentId: props.environmentId, threadId })
          }
          className="min-h-[44px] min-w-0 flex-1 justify-center active:opacity-70"
        >
          <AppText textRole="footnote" numberOfLines={1} className="text-foreground">
            {name}
          </AppText>
        </Pressable>
        <AppText textRole="footnote" className="text-foreground-muted tabular-nums">
          {usage}
        </AppText>
        {threadId !== null && canMove ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Move ${{ name }} to another machine`}
            onPress={() => {
              collapseWarning();
              navigation.navigate("ThreadHandoff", {
                environmentId: props.environmentId,
                threadId,
              });
            }}
            className="min-h-[44px] min-w-[44px] items-center justify-center active:opacity-70"
          >
            <AppText textRole="footnote" className="font-t3-medium text-foreground">
              {gt`Move`}
            </AppText>
          </Pressable>
        ) : null}
        {threadId !== null && props.canForceStop && permitted ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Force stop ${{ name }}`}
            disabled={stopping}
            onPress={() => {
              // The server targets the active run, else the latest that started, and refuses a
              // stale id as superseded. Binding it means a run started while the dialog was open
              // is never the one stopped; a thread that never ran is stopped by thread alone.
              const latestRun = thread?.latestRun ?? null;
              const runId =
                latestRun !== null && latestRun.status !== "queued" ? latestRun.runId : null;
              Dialog.confirm({
                title: gt`Force stop the agent?`,
                message: gt`Force stop kills ${{ name }}'s processes and ends its turn.`,
                confirmText: gt`Force stop`,
                destructive: true,
                onConfirm: () => void forceStop(threadId, runId),
              });
            }}
            className={`min-h-[44px] justify-center active:opacity-70 ${stopping ? "opacity-50" : ""}`}
          >
            <AppText textRole="footnote" className="font-t3-medium text-danger-foreground">
              {stopping ? gt`Stopping...` : gt`Force stop`}
            </AppText>
          </Pressable>
        ) : null}
      </View>
      {thread !== null && moveRequest !== null ? (
        <AskToMove
          thread={thread}
          request={moveRequest}
          onAsked={() =>
            props.onOpenThread({ environmentId: props.environmentId, threadId: thread.id })
          }
        />
      ) : null}
    </View>
  );
}

/** For a thread mid-turn, which Move refuses. Opens the thread, where the move card appears. */
function AskToMove(props: {
  readonly thread: EnvironmentThreadShell;
  readonly request: string;
  readonly onAsked: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [asking, setAsking] = useState(false);
  const ask = async (alreadyStopped = false) => {
    setAsking(true);
    const outcome = await askThreadToMove({
      thread: props.thread,
      request: props.request,
      alreadyStopped,
      messageId: MessageId.make(uuidv4()),
      creationSource: "mobile",
      interruptTurn,
      startTurn,
    });
    setAsking(false);
    if (outcome.kind === "cancelled") return;
    if (outcome.kind === "failed") {
      // A stopped thread soon leaves the warning, and its button with it.
      void Dialog.confirm({
        title: m(outcome.title),
        message: errorDisplayMessage(outcome.error, m) ?? undefined,
        confirmText: gt`Try again`,
        onConfirm: () => void ask(outcome.stopped),
      });
      return;
    }
    props.onAsked();
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Ask ${{ name: props.thread.title }} to pause and move`}
      disabled={asking}
      onPress={() => void ask()}
      className={`min-h-[44px] justify-center self-start active:opacity-70 ${asking ? "opacity-50" : ""}`}
    >
      <AppText textRole="footnote" className="font-t3-medium text-primary-text">
        {gt`Ask to pause and move`}
      </AppText>
    </Pressable>
  );
}
