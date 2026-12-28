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
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm } from "../../ui/uikit.ts";
import { hostPressureAgentUsage } from "../home/hostPressureAgentUsage.ts";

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
  const m = useMessages();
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
        ? m(msg("Machine overloaded"))
        : m(msg("High memory use"));
    return {
      title,
      detail: m(summary),
      open: () => void openMemoryNote(environmentId, threadId, agent, title),
    };
  }
  const usage = hostPressureAgentUsage(m, agent, rankedBy);
  async function openMemoryNote(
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
        : m(
            msg`${{ kind: m(memoryRunKindLabel(run.kind)) }}: ${{ label: run.label }} (${{ size: formatBytes(run.memoryBytes) }})`,
          ),
      growth === null
        ? m(msg`This thread is using ${{ usage }} of memory.`)
        : m(
            msg`This thread is using ${{ usage }} of memory, growing ${{ growth: formatBytes(growth) }} a minute.`,
          ),
      m(msg`Standing out for ${{ duration: formatDuration(display.durationMs, m) }}.`),
      display.lastAction,
    ]
      .filter(Boolean)
      .join("\n");
    const target = display.stopTarget;
    if (
      target === null ||
      !appAtomRegistry.get(serverEnvironment.memoryStopRun.permissionAtom(environmentId))
    ) {
      alert(title, message);
      return;
    }
    const confirmed = await confirm({
      title,
      message,
      confirmText: m(memoryStopRunLabel(target.kind)),
      destructive: true,
    });
    if (!confirmed) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.memoryStopRun,
      { environmentId, input: { threadId, runId: target.runId } },
      { reportFailure: false },
    );
    alert(
      title,
      result._tag === "Success" ? result.value.message : m(msg("Could not stop the run")),
    );
  }
  return rankedBy === "memory"
    ? {
        title: m(msg("Low on memory")),
        detail: m(
          msg`Using ${{ usage }} while this machine is low on memory. Stopping it helps the rest.`,
        ),
      }
    : {
        title: m(msg("Machine overloaded")),
        detail: m(
          msg`Using ${{ usage }} while this machine is overloaded. Stopping it helps the rest.`,
        ),
      };
}

export function showThreadHostPressureNote(note: ThreadHostPressureNote): void {
  if (note.open) note.open();
  else alert(note.title, note.detail);
}

/** Marks a thread whose agent is among the heaviest on a machine short on memory or CPU. */
export function ThreadHostPressureIcon(props: {
  readonly note: ThreadHostPressureNote;
  readonly color?: string;
  readonly opacity?: number;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => showThreadHostPressureNote(props.note)}
      accessibilityTitle={props.note.detail}
      layout={{ padding: 2 }}
    >
      <Icon
        name="exclamationmark.triangle"
        size={11}
        color={props.color ?? theme.warningForeground}
        opacity={props.opacity}
      />
    </Pressable>
  );
}
