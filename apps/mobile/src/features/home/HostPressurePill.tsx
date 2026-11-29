import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  hideHostPressure,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  HOST_PRESSURE_KINDS,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type RunId,
  hostPressureRanking,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Sheet } from "../../components/ui/Sheet";
import { Toast } from "../../components/ui/Toast";
import { formatBytes } from "../../lib/formatBytes";
import { useNowMinuteMs } from "../../lib/clock";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { hostPressureAgentUsage } from "./hostPressureAgentUsage";

type GT = ReturnType<typeof useGT>;
type SelectThread = (thread: EnvironmentThreadShell) => void;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Severe kinds this device has not hidden, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly canForceStop: boolean;
};

/**
 * Only severe pressure earns a warning: a machine that is merely busy is working as intended.
 * One pill however many machines are strained; swiping it away hides it until the problem clears.
 */
export function HostPressurePill(props: { readonly onSelectThread: SelectThread }) {
  const gt = useGT();
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const now = useNowMinuteMs();
  const [detailsOpen, setDetailsOpen] = useState(false);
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
                },
              ]
            : [];
        });
  if (strained.length === 0) return null;
  const only = strained.length === 1 ? strained[0]! : null;
  const title =
    only === null
      ? machinesTitle(gt, strained)
      : kindTitle(gt, only.kinds[0]!, configs.size > 1 ? only.label : null);
  const canHideUntilClear = canHideHostPressureUntilClear(strained);
  const hide = (choice: HostPressureHide) => {
    setDetailsOpen(false);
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
    <>
      <Toast
        message={title}
        tone="warning"
        singleLine
        action={{ label: gt("Details"), onPress: () => setDetailsOpen(true) }}
        dismissMode="swipe"
        onDismiss={() => hide(canHideUntilClear ? "untilClear" : "hour")}
      />
      {detailsOpen ? (
        <DetailsSheet
          title={title}
          strained={strained}
          machineName={only !== null && configs.size > 1 ? only.label : null}
          canHideUntilClear={canHideUntilClear}
          onHide={hide}
          onClose={() => setDetailsOpen(false)}
          onSelectThread={(thread) => {
            setDetailsOpen(false);
            props.onSelectThread(thread);
          }}
        />
      ) : null}
    </>
  );
}

function DetailsSheet(props: {
  readonly title: string;
  readonly strained: ReadonlyArray<Strained>;
  readonly machineName: string | null;
  readonly canHideUntilClear: boolean;
  readonly onHide: (choice: HostPressureHide) => void;
  readonly onClose: () => void;
  readonly onSelectThread: SelectThread;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const only = props.strained.length === 1 ? props.strained[0]! : null;
  return (
    <Sheet title={props.title} onClose={props.onClose}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        {only === null ? (
          <MachinesDetails strained={props.strained} onSelectThread={props.onSelectThread} />
        ) : (
          <SingleMachineDetails
            entry={only}
            machineName={props.machineName}
            onSelectThread={props.onSelectThread}
          />
        )}
        <View className="gap-2 border-t border-border pt-4">
          {props.canHideUntilClear ? (
            <Button
              label={gt("Hide until it clears")}
              tone="secondary"
              fullWidth
              onPress={() => props.onHide("untilClear")}
            />
          ) : null}
          <Button
            label={gt("Hide for 1 hour")}
            tone="secondary"
            fullWidth
            onPress={() => props.onHide("hour")}
          />
          <Button
            label={gt("Hide until tomorrow")}
            tone="secondary"
            fullWidth
            onPress={() => props.onHide("tomorrow")}
          />
        </View>
      </ScrollView>
    </Sheet>
  );
}

/** Overload covers both CPU and storage stalls, which share one title. */
const titleGroup = (kind: HostPressureKind) => (kind === "io" ? "cpu" : kind);

function machinesTitle(gt: GT, strained: ReadonlyArray<Strained>): string {
  const count = strained.length;
  const groups = new Set(strained.map((entry) => titleGroup(entry.kinds[0]!)));
  if (groups.size > 1) return gt("{count} machines need attention", { count });
  switch ([...groups][0]!) {
    case "memory":
      return gt("Memory is slowing agents on {count} machines", { count });
    case "disk":
      return gt("{count} machines are almost out of disk space", { count });
    default:
      return gt("{count} machines are overloaded", { count });
  }
}

function kindTitle(gt: GT, kind: HostPressureKind, name: string | null): string {
  switch (kind) {
    case "memory":
      return name === null
        ? gt("Memory is slowing agents down")
        : gt("Memory is slowing agents on {name}", { name });
    case "disk":
      return name === null
        ? gt("Almost out of disk space")
        : gt("{name} is almost out of disk space", { name });
    case "cpu":
    case "io":
      return name === null ? gt("Machine overloaded") : gt("{name} is overloaded", { name });
  }
}

/** Without a single machine's reading, the disk explanation leaves out the free space. */
function kindExplanation(gt: GT, kind: HostPressureKind, pressure: HostPressure | null): string {
  switch (kind) {
    case "memory":
      return gt(
        "Agents keep waiting while the system frees up memory, so they may stop responding. Stopping the largest agent helps the rest.",
      );
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? gt("Agents fail once the disk is full. Remove worktrees you no longer need.")
        : gt(
            "{free} left where T3 Code keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.",
            { free: formatBytes(pressure.diskFreeBytes) },
          );
    case "cpu":
      return gt("Work waits for a free CPU most of the time, so agents and builds run slowly.");
    case "io":
      return gt("Work waits on disk reads and writes most of the time, so agents run slowly.");
  }
}

function SingleMachineDetails(props: {
  readonly entry: Strained;
  readonly machineName: string | null;
  readonly onSelectThread: SelectThread;
}) {
  const gt = useGT();
  const { pressure } = props.entry;
  return (
    <>
      {props.entry.kinds.map((kind) => (
        <View key={kind} className="gap-1">
          {props.entry.kinds.length > 1 ? (
            <AppText textRole="footnote" className="font-t3-medium text-foreground">
              {kindTitle(gt, kind, props.machineName)}
            </AppText>
          ) : null}
          <AppText textRole="footnote" className="text-foreground-muted">
            {kindExplanation(gt, kind, pressure)}
          </AppText>
        </View>
      ))}
      <AgentRows entry={props.entry} onSelectThread={props.onSelectThread} />
    </>
  );
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly onSelectThread: SelectThread;
}) {
  const gt = useGT();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      {kinds.map((kind) => (
        <View key={kind} className="gap-1">
          {kinds.length > 1 ? (
            <AppText textRole="footnote" className="text-foreground">
              {kindTitle(gt, kind, null)}
            </AppText>
          ) : null}
          <AppText textRole="footnote" className="text-foreground-muted">
            {kindExplanation(gt, kind, null)}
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
                {entry.kinds.map((kind) => kindTitle(gt, kind, null)).join(" · ")}
              </AppText>
            ) : null}
          </View>
          <AgentRows entry={entry} onSelectThread={props.onSelectThread} />
        </View>
      ))}
    </>
  );
}

function AgentRows(props: { readonly entry: Strained; readonly onSelectThread: SelectThread }) {
  const rankedBy = hostPressureRanking(props.entry.pressure);
  return props.entry.pressure.heaviestAgents.map((agent, index) => (
    <HostPressureAgentRow
      key={agent.threadId ?? `${agent.agent}:${index}`}
      environmentId={props.entry.environmentId}
      agent={agent}
      rankedBy={rankedBy}
      canForceStop={props.entry.canForceStop}
      onSelectThread={props.onSelectThread}
    />
  ));
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
  readonly canForceStop: boolean;
  readonly onSelectThread: SelectThread;
}) {
  const gt = useGT();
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
  const name =
    thread?.title ??
    (threadId === null ? gt("{agent} (shared)", { agent: props.agent.agent }) : props.agent.agent);
  const usage = hostPressureAgentUsage(gt, props.agent, props.rankedBy);
  const forceStop = async (target: NonNullable<typeof threadId>, runId: RunId | null) => {
    setStopping(true);
    const result = await forceStopThread({
      environmentId: props.environmentId,
      input: runId === null ? { threadId: target } : { threadId: target, runId },
    });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(gt("Could not force stop the agent"));
    }
  };
  return (
    <View className="flex-row items-center gap-3">
      <Pressable
        accessibilityRole={thread === null ? undefined : "link"}
        disabled={thread === null}
        onPress={() => (thread === null ? undefined : props.onSelectThread(thread))}
        className="min-w-0 flex-1 active:opacity-70"
      >
        <AppText textRole="footnote" numberOfLines={1} className="text-foreground">
          {name}
        </AppText>
      </Pressable>
      <AppText textRole="footnote" className="text-foreground-muted tabular-nums">
        {usage}
      </AppText>
      {threadId !== null && props.canForceStop && permitted ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Force stop {name}", { name })}
          disabled={stopping}
          hitSlop={8}
          onPress={() => {
            // The server targets the active run, else the latest that started, and refuses a
            // stale id as superseded. Binding it means a run started while the dialog was open
            // is never the one stopped; a thread that never ran is stopped by thread alone.
            const latestRun = thread?.latestRun ?? null;
            const runId =
              latestRun !== null && latestRun.status !== "queued" ? latestRun.runId : null;
            Dialog.confirm({
              title: gt("Force stop the agent?"),
              message: gt("Force stop kills {name}''s processes and ends its turn.", { name }),
              confirmText: gt("Force stop"),
              destructive: true,
              onConfirm: () => void forceStop(threadId, runId),
            });
          }}
          className={`active:opacity-70 ${stopping ? "opacity-50" : ""}`}
        >
          <AppText textRole="footnote" className="font-t3-medium text-danger-foreground">
            {stopping ? gt("Stopping...") : gt("Force stop")}
          </AppText>
        </Pressable>
      ) : null}
    </View>
  );
}
