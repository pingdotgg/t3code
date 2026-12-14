import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  hideHostPressure,
  macOSMemoryMessage,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import { hostReportsMoveBlockers, threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  HOST_PRESSURE_KINDS,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type RunId,
  hostPressureRanking,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { createContext, use, useEffect, useState, useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { useCanMoveThreads } from "../../state/peerLinks.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm } from "../../ui/uikit.ts";
import { hostPressureAgentUsage } from "./hostPressureAgentUsage.ts";

export type OpenThread = (target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: import("@t3tools/contracts").ThreadId;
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

/** Collapsed pill height (42pt minHeight + 2pt border) + 12pt bottom offset + 8pt breathing room. */
const HOST_PRESSURE_COLLAPSED_CLEARANCE = 64;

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
  const insets = useSafeArea("left", "right", "bottom");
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
  const clearance = visible
    ? Platform.OS === "android"
      ? insets.bottom + HOST_PRESSURE_COLLAPSED_CLEARANCE
      : HOST_PRESSURE_COLLAPSED_CLEARANCE
    : 0;
  const { onClearanceChange } = props;
  useEffect(() => {
    onClearanceChange?.(clearance);
  }, [clearance, onClearanceChange]);

  if (!visible) return null;

  const only = strained.length === 1 ? strained[0]! : null;
  const title =
    only === null ? machinesTitle(m, strained) : kindTitle(m, only.kinds[0]!, only.label);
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
        bottom: insets.bottom + 12,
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
              <ScrollView
                contentInsetAdjustmentBehavior="never"
                isNestedScrollingEnabled
                layout={{ maxHeight: 280 }}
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

const titleGroup = (kind: HostPressureKind) => (kind === "io" ? "cpu" : kind);
const startsTitleGroup = (kinds: ReadonlyArray<HostPressureKind>, index: number) =>
  index === 0 || titleGroup(kinds[index]!) !== titleGroup(kinds[index - 1]!);

function machinesTitle(resolve: MessageResolver, strained: ReadonlyArray<Strained>): string {
  const count = strained.length;
  const groups = new Set(strained.map((entry) => titleGroup(entry.kinds[0]!)));
  if (groups.size > 1) return resolve(msg`${{ count }} machines need attention`);
  switch ([...groups][0]!) {
    case "memory":
      return resolve(msg`${{ count }} machines are low on memory`);
    case "disk":
      return resolve(msg`${{ count }} machines are almost out of disk space`);
    default:
      return resolve(msg`${{ count }} machines are overloaded`);
  }
}

function kindTitle(resolve: MessageResolver, kind: HostPressureKind, name: string | null): string {
  switch (kind) {
    case "memory":
      return name === null
        ? resolve(msg("Low on memory"))
        : resolve(msg`${{ name }} is low on memory`);
    case "disk":
      return name === null
        ? resolve(msg("Almost out of disk space"))
        : resolve(msg`${{ name }} is almost out of disk space`);
    case "cpu":
    case "io":
      return name === null
        ? resolve(msg("Machine overloaded"))
        : resolve(msg`${{ name }} is overloaded`);
  }
}

function kindExplanation(
  resolve: MessageResolver,
  kind: HostPressureKind,
  pressure: HostPressure | null,
): string {
  switch (kind) {
    case "memory":
      return resolve(
        msg(
          "Agents keep waiting while the system frees up memory, so they may stop responding. Stopping the largest agent helps the rest.",
        ),
      );
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? resolve(msg("Agents fail once the disk is full. Remove worktrees you no longer need."))
        : resolve(
            msg`${{ free: formatBytes(pressure.diskFreeBytes) }} left where T3 Code keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.`,
          );
    case "cpu":
      return resolve(
        msg("Work waits for a free CPU most of the time, so agents and builds run slowly."),
      );
    case "io":
      return resolve(
        msg("Work waits on disk reads and writes most of the time, so agents run slowly."),
      );
  }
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
      {props.entry.kinds.map((kind, index) => (
        <View key={kind} layout={{ gap: 4 }}>
          {props.entry.kinds.length > 1 && startsTitleGroup(props.entry.kinds, index) ? (
            <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
              {kindTitle(m, kind, props.machineName)}
            </Text>
          ) : null}
          <Text fontSize={13} lineHeight={18} color={theme.muted}>
            {kind === "memory" && pressure?.macOSMemory
              ? m(macOSMemoryMessage(pressure.macOSMemory, formatBytes))
              : kindExplanation(m, kind, pressure)}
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
      {kinds.map((kind, index) => (
        <View key={kind} layout={{ gap: 4 }}>
          {kinds.length > 1 && startsTitleGroup(kinds, index) ? (
            <Text fontSize={13} color={theme.foreground}>
              {kindTitle(m, kind, null)}
            </Text>
          ) : null}
          <Text fontSize={13} lineHeight={18} color={theme.muted}>
            {kindExplanation(m, kind, null)}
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
                {[...new Set(entry.kinds.map((kind) => kindTitle(m, kind, null)))].join(" · ")}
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
  const canMove =
    useCanMoveThreads(props.environmentId) &&
    props.canMove &&
    thread !== null &&
    threadCanMoveNow(thread);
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
        layout={{ flex: 1, minWidth: 0 }}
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
          style={{ opacity: stopping ? 0.5 : 1 }}
        >
          <Text fontSize={13} fontWeight="medium" color={theme.danger}>
            {stopping ? m(msg("Stopping...")) : m(msg("Force stop"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
