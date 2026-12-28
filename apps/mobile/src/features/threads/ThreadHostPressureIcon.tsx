import { useAtomValue } from "@effect/atom-react";
import {
  hostPressureMemoryDisplay,
  hostPressureMemorySummary,
  memoryRunKindLabel,
  memoryStopRunLabel,
} from "@t3tools/client-runtime/host-pressure-memory";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostPressureAgent,
  hostPressureCulprit,
  hostPressureRanking,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { hostPressureAgentUsage } from "../home/hostPressureAgentUsage";

export interface ThreadHostPressureNote {
  readonly title: string;
  readonly detail: string;
  /** Set when the server says what is using the memory; the dialog is built when it opens. */
  readonly open?: () => void;
}

/** Set while the thread's agent is among the heaviest on a connected machine short on memory or CPU. */
export function useThreadHostPressureNote(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadHostPressureNote | null {
  const gt = useGT();
  const m = useMessages();
  // Selects the server's own agent object and primitives, so only culprit rows re-render.
  const agent = useAtomValue(environmentServerConfigsAtom, (configs) =>
    hostPressureCulprit(configs.get(environmentId)?.hostPressure, threadId),
  );
  const rankedBy = useAtomValue(environmentServerConfigsAtom, (configs) => {
    const pressure = configs.get(environmentId)?.hostPressure;
    return pressure === undefined ? "memory" : hostPressureRanking(pressure);
  });
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  if (agent === null || !connected) return null;
  const summary = hostPressureMemorySummary(agent, formatBytes);
  if (summary !== null) {
    const title =
      rankedBy === "cpu" && agent.memoryWarned !== true
        ? gt`Machine overloaded`
        : gt`High memory use`;
    return {
      title,
      detail: m(summary),
      open: () => openMemoryNote(environmentId, threadId, agent, title),
    };
  }
  const usage = hostPressureAgentUsage(gt, agent, rankedBy);
  function openMemoryNote(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    agent: HostPressureAgent,
    title: string,
  ) {
    const display = hostPressureMemoryDisplay(agent, Date.now());
    if (display === null) return;
    const run = display.stopTarget ?? display.runs[0];
    const usage = formatBytes(display.memoryBytes);
    const growth = display.growthBytesPerMinute;
    const message = [
      run === undefined
        ? null
        : gt`${{ kind: m(memoryRunKindLabel(run.kind)) }}: ${{ label: run.label }} (${{ size: formatBytes(run.memoryBytes) }})`,
      growth === null
        ? gt`This thread is using ${{ usage }} of memory.`
        : gt`This thread is using ${{ usage }} of memory, growing ${{ growth: formatBytes(growth) }} a minute.`,
      gt`Standing out for ${{ duration: formatDuration(display.durationMs, m) }}.`,
      display.lastAction,
    ]
      .filter(Boolean)
      .join("\n");
    const target = display.stopTarget;
    if (
      target === null ||
      !appAtomRegistry.get(serverEnvironment.memoryStopRun.permissionAtom(environmentId))
    ) {
      Dialog.alert(title, message);
      return;
    }
    void Dialog.confirm({
      title,
      message,
      confirmText: m(memoryStopRunLabel(target.kind)),
      destructive: true,
      onConfirm: () =>
        void runAtomCommand(
          appAtomRegistry,
          serverEnvironment.memoryStopRun,
          { environmentId, input: { threadId, runId: target.runId } },
          { reportFailure: false },
        ).then((result) =>
          Dialog.alert(
            result._tag === "Success" ? result.value.message : gt`Could not stop the run`,
          ),
        ),
    });
  }
  return rankedBy === "memory"
    ? {
        title: gt`Low on memory`,
        detail: gt`Using ${{ usage }} while this machine is low on memory. Stopping it helps the rest.`,
      }
    : {
        title: gt`Machine overloaded`,
        detail: gt`Using ${{ usage }} while this machine is overloaded. Stopping it helps the rest.`,
      };
}

export function showThreadHostPressureNote(note: ThreadHostPressureNote) {
  if (note.open) note.open();
  else Dialog.alert(note.title, note.detail);
}

/** Marks a thread whose agent is among the heaviest on a machine short on memory or CPU. */
export function ThreadHostPressureIcon(props: {
  readonly note: ThreadHostPressureNote;
  readonly tintColorClassName: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.note.detail}
      hitSlop={8}
      onPress={() => showThreadHostPressureNote(props.note)}
      onLongPress={() => undefined}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <SymbolView
        name="exclamationmark.triangle"
        size={11}
        tintColorClassName={props.tintColorClassName}
        type="monochrome"
      />
    </Pressable>
  );
}
