import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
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
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_PRESSURE_KINDS,
  hostPressureRanking,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { createContext, use, useEffect, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { useCanMoveThreads, usePeerLinks } from "../../state/peerLinks.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import type { DetailRoutes } from "../../routes.ts";
import { randomUUID } from "../../platform/native.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm } from "../../ui/uikit.ts";
import { StoreUpdatePill, useOfferedStoreUpdate } from "../appStore/StoreUpdatePill.tsx";
import { hostPressureAgentUsage } from "./hostPressureAgentUsage.ts";

export type OpenThread = (target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: import("@t3tools/contracts/baseSchemas").ThreadId;
  readonly title?: string;
}) => void;

type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly canForceStop: boolean;
  readonly canMove: boolean;
};

const NO_THREAD = Atom.make(null);

function useNowMinuteMs(): number {
  const minute = useSyncExternalStore(
    minuteTick.subscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  return Date.parse(`${minute}:00Z`);
}

/** The collapsed pill's height and the room above it. */
const HOST_PRESSURE_COLLAPSED_HEIGHT = 42 + 2 + 8;

// Leaving the warning for another screen collapses it, as opening a thread does.
const CollapseWarning = createContext<() => void>(() => {});

/**
 * apps/mobile's HostPressurePill: one warning pill however many machines are strained.
 * Expands in place to explain CPU/memory/disk breakdown, per-agent usage, Force stop, and hide options.
 */
export function HostPressurePill(props: {
  readonly onOpenThread: OpenThread;
  readonly onClearanceChange?: (clearance: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const bottomOffset = useFloatingBottom(12);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const loaded = useAtomValue(preferencesLoadedAtom);
  const dismissals = useAtomValue(preferencesAtom, (prefs) => prefs.hostPressureDismissals);
  const now = useNowMinuteMs();
  const [expanded, setExpanded] = useState(false);

  const strained: Strained[] = [];
  if (loaded) {
    for (const [environmentId, config] of configs) {
      const pressure = config.hostPressure;
      const connected = presentations.get(environmentId)?.connection.phase === "connected";
      if (!connected || pressure === undefined) continue;
      const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
      if (kinds.length > 0) {
        strained.push({
          environmentId,
          label: config.environment.label,
          pressure,
          kinds,
          canForceStop: config.environment.capabilities.threadForceStop === true,
          canMove: hostReportsMoveBlockers(config),
        });
      }
    }
  }
  const visible = loaded && strained.length > 0;
  // With no machine to warn about, the slot offers a store update.
  const storeUpdate = useOfferedStoreUpdate();
  const clearance =
    visible || storeUpdate !== null ? bottomOffset + HOST_PRESSURE_COLLAPSED_HEIGHT : 0;
  const { onClearanceChange } = props;
  useEffect(() => {
    onClearanceChange?.(clearance);
  }, [clearance, onClearanceChange]);

  if (!visible) return storeUpdate === null ? null : <StoreUpdatePill update={storeUpdate} />;

  const only = strained.length === 1 ? strained[0]! : null;
  const title = m(
    only === null ? hostPressureSummary(strained) : hostPressureTitle(only.kinds[0]!, only.label),
  );
  const canHideUntilClear = canHideHostPressureUntilClear(strained);

  const hide = (choice: HostPressureHide) => {
    setExpanded(false);
    void savePreferences({
      hostPressureDismissals: hideHostPressure(
        readPreferences().hostPressureDismissals,
        strained,
        choice,
        Date.now(),
      ),
    });
  };

  return (
    <View
      layout={{
        position: "absolute",
        left: insets.left + 16,
        right: insets.right + 16,
        bottom: bottomOffset,
      }}
    >
      <View
        layout={{ borderWidth: 1, overflow: "hidden" }}
        style={{
          background: theme.warningBackground,
          borderColor: theme.warningBorder,
          cornerRadius: expanded ? 18 : 22,
        }}
      >
        <Pressable
          onPress={() => setExpanded((current) => !current)}
          layout={{
            minHeight: 42,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 14,
            paddingRight: 12,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Icon name="exclamationmark.triangle" size={14} color={theme.warningForeground} />
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.warningForeground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1, minWidth: 0 }}
          >
            {title}
          </Text>
          <Icon
            name={expanded ? "chevron.up" : "chevron.down"}
            size={11}
            color={theme.warningForeground}
          />
        </Pressable>
        {expanded ? (
          <View style={{ background: theme.cardAlt }}>
            <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
            <View
              layout={{
                gap: 12,
                paddingLeft: 14,
                paddingRight: 14,
                paddingBottom: 14,
                paddingTop: 4,
              }}
            >
              {/* Nitro defaults to flex: 1, which collapses inside this auto-height warning. */}
              <ScrollView
                contentInsetAdjustmentBehavior="never"
                isNestedScrollingEnabled
                layout={{ flex: 0, maxHeight: 280 }}
              >
                <ScrollViewContent layout={{ gap: 12, paddingTop: 8 }}>
                  <CollapseWarning value={() => setExpanded(false)}>
                    {only === null ? (
                      <MachinesDetails
                        strained={strained}
                        onOpenThread={(target) => {
                          setExpanded(false);
                          props.onOpenThread(target);
                        }}
                      />
                    ) : (
                      <SingleMachineDetails
                        entry={only}
                        machineName={only.label}
                        onOpenThread={(target) => {
                          setExpanded(false);
                          props.onOpenThread(target);
                        }}
                      />
                    )}
                  </CollapseWarning>
                </ScrollViewContent>
              </ScrollView>
              <View layout={{ gap: 6 }}>
                <Text fontSize={12} color={theme.muted}>
                  {m(msg("Dismiss notice"))}
                </Text>
                <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 18 }}>
                  {canHideUntilClear ? (
                    <HideOption
                      label={m(msg("Until it clears"))}
                      onPress={() => hide("untilClear")}
                    />
                  ) : null}
                  <HideOption label={m(msg("1 hour"))} onPress={() => hide("hour")} />
                  <HideOption label={m(msg("Tomorrow"))} onPress={() => hide("tomorrow")} />
                </View>
              </View>
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function HideOption(props: { readonly label: string; readonly onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable onPress={props.onPress} layout={{ paddingTop: 4, paddingBottom: 4 }}>
      <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function SingleMachineDetails(props: {
  readonly entry: Strained;
  readonly machineName: string | null;
  readonly onOpenThread: OpenThread;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { pressure } = props.entry;
  return (
    <>
      {props.entry.kinds.map((kind) => (
        <View key={kind} layout={{ gap: 4 }}>
          {props.entry.kinds.length > 1 ? (
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {m(hostPressureTitle(kind, props.machineName))}
            </Text>
          ) : null}
          <Text fontSize={13} lineHeight={18} color={theme.muted}>
            {m(hostPressureExplanation(kind, pressure, formatBytes))}
          </Text>
        </View>
      ))}
      <AgentRows entry={props.entry} onOpenThread={props.onOpenThread} />
    </>
  );
}

function MachinesDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly onOpenThread: OpenThread;
}) {
  const theme = useTheme();
  const m = useMessages();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      {kinds.map((kind) => (
        <View key={kind} layout={{ gap: 4 }}>
          {kinds.length > 1 ? (
            <Text fontSize={13} color={theme.foreground}>
              {m(hostPressureTitle(kind, null))}
            </Text>
          ) : null}
          <Text fontSize={13} lineHeight={18} color={theme.muted}>
            {m(hostPressureExplanation(kind, null, formatBytes))}
          </Text>
        </View>
      ))}
      {props.strained.map((entry) => (
        <View key={entry.environmentId} layout={{ gap: 8 }}>
          <View layout={{ height: 1 }} style={{ background: theme.border }} />
          <View layout={{ gap: 2 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {entry.label}
            </Text>
            {kinds.length > 1 ? (
              <Text fontSize={12} color={theme.muted}>
                {entry.kinds.map((kind) => m(hostPressureTitle(kind, null))).join(" · ")}
              </Text>
            ) : null}
          </View>
          {entry.kinds.includes("memory") && entry.pressure.macOSMemory ? (
            <Text fontSize={13} lineHeight={18} color={theme.muted}>
              {m(macOSMemoryMessage(entry.pressure.macOSMemory, formatBytes))}
            </Text>
          ) : null}
          <AgentRows entry={entry} onOpenThread={props.onOpenThread} />
        </View>
      ))}
    </>
  );
}

function AgentRows(props: { readonly entry: Strained; readonly onOpenThread: OpenThread }) {
  const rankedBy = hostPressureRanking(props.entry.pressure);
  return (
    <>
      {props.entry.pressure.heaviestAgents.map((agent, index) => (
        <HostPressureAgentRow
          key={agent.threadId ?? `${agent.agent}:${index}`}
          environmentId={props.entry.environmentId}
          agent={agent}
          rankedBy={rankedBy}
          canForceStop={props.entry.canForceStop}
          canMove={props.entry.canMove}
          onOpenThread={props.onOpenThread}
        />
      ))}
    </>
  );
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
  readonly canForceStop: boolean;
  readonly canMove: boolean;
  readonly onOpenThread: OpenThread;
}) {
  const theme = useTheme();
  const m = useMessages();
  const threadId = props.agent.threadId;
  const thread = useAtomValue(
    threadId === null
      ? NO_THREAD
      : environmentThreadShells.quietThreadShellAtom(scopeThreadRef(props.environmentId, threadId)),
  );
  const permitted = useAtomValue(
    orchestrationEnvironment.forceStopThread.permissionAtom(props.environmentId),
  );
  const [stopping, setStopping] = useState(false);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const collapseWarning = use(CollapseWarning);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const movesThreads = useCanMoveThreads(props.environmentId);
  const canMove = movesThreads && props.canMove && thread !== null && threadCanMoveNow(thread);
  // Listing links asks every linked machine whether it answers, so only a thread that may be asked reads them.
  const askable = movesThreads && thread !== null && threadCanBeAskedToMove(thread);
  const links = usePeerLinks(askable ? props.environmentId : null);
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
    (threadId === null ? m(msg`${{ agent: props.agent.agent }} (shared)`) : props.agent.agent);
  const usage = hostPressureAgentUsage(m, props.agent, props.rankedBy);

  const forceStop = async (target: NonNullable<typeof threadId>, runId: RunId | null) => {
    setStopping(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      orchestrationEnvironment.forceStopThread,
      {
        environmentId: props.environmentId,
        input: runId === null ? { threadId: target } : { threadId: target, runId },
      },
      { reportFailure: false },
    );
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      alert(mNow(msg("Could not force stop the agent")), "");
    }
  };

  return (
    <View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Pressable
          onPress={() => {
            if (threadId !== null) {
              props.onOpenThread({
                environmentId: props.environmentId,
                threadId,
                title: name,
              });
            }
          }}
          layout={{ flex: 1, minWidth: 0, minHeight: 48, justifyContent: "center" }}
        >
          <Text fontSize={13} color={theme.foreground} numberOfLines={1} iosRenderer="label">
            {name}
          </Text>
        </Pressable>
        <Text fontSize={13} color={theme.muted}>
          {usage}
        </Text>
        {threadId !== null && canMove ? (
          <Pressable
            layout={{ minWidth: 48, minHeight: 48, alignItems: "center", justifyContent: "center" }}
            onPress={() => {
              collapseWarning();
              navigation.push("ThreadHandoff", { environmentId: props.environmentId, threadId });
            }}
          >
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {m(msg("Move"))}
            </Text>
          </Pressable>
        ) : null}
        {threadId !== null && props.canForceStop && permitted ? (
          <Pressable
            onPress={() => {
              if (stopping) return;
              const latestRun = thread?.latestRun ?? null;
              const runId =
                latestRun !== null && latestRun.status !== "queued" ? latestRun.runId : null;
              void confirm({
                title: m(msg("Force stop the agent?")),
                message: m(msg`Force stop kills ${{ name }}'s processes and ends its turn.`),
                confirmText: m(msg("Force stop")),
                destructive: true,
              }).then((confirmed) => {
                if (confirmed) void forceStop(threadId, runId);
              });
            }}
            layout={{ minHeight: 48, justifyContent: "center" }}
            style={{ opacity: stopping ? 0.5 : 1 }}
          >
            <Text fontSize={13} fontWeight="medium" color={theme.danger}>
              {stopping ? m(msg("Stopping...")) : m(msg("Force stop"))}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {thread !== null && moveRequest !== null ? (
        <AskToMove
          thread={thread}
          request={moveRequest}
          onAsked={() =>
            props.onOpenThread({
              environmentId: props.environmentId,
              threadId: thread.id,
              title: thread.title,
            })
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
  const theme = useTheme();
  const m = useMessages();
  const [asking, setAsking] = useState(false);
  const ask = async (alreadyStopped = false) => {
    setAsking(true);
    const outcome = await askThreadToMove({
      thread: props.thread,
      request: props.request,
      alreadyStopped,
      messageId: MessageId.make(randomUUID()),
      creationSource: "mobile",
      interruptTurn: (target) =>
        runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, target, {
          reportFailure: false,
        }),
      startTurn: (target) =>
        runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, target, {
          reportFailure: false,
        }),
    });
    setAsking(false);
    if (outcome.kind === "cancelled") return;
    if (outcome.kind === "failed") {
      // A stopped thread soon leaves the warning, and its button with it.
      const again = await confirm({
        title: mNow(outcome.title),
        message: errorDisplayMessage(outcome.error, mNow) ?? "",
        confirmText: mNow(msg("Try again")),
      });
      if (again) void ask(outcome.stopped);
      return;
    }
    props.onAsked();
  };
  return (
    <Pressable
      disabled={asking}
      onPress={() => void ask()}
      accessibilityTitle={m(msg`Ask ${{ name: props.thread.title }} to pause and move`)}
      layout={{ minHeight: 48, justifyContent: "center", alignSelf: "flex-start" }}
      style={{ opacity: asking ? 0.5 : 1 }}
    >
      <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
        {m(msg("Ask to pause and move"))}
      </Text>
    </Pressable>
  );
}
