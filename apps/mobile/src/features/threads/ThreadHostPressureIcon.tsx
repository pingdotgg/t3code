import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type HostPressureAgent,
  type ThreadId,
  hostPressureCulprit,
  hostPressureRanking,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { environmentPresentations } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import { hostPressureAgentUsage } from "../home/hostPressureAgentUsage";

export interface ThreadHostPressureNote {
  readonly title: string;
  readonly detail: string;
}

interface ActiveHostPressureEntry {
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
}

const EMPTY_HOST_PRESSURE: ReadonlyMap<string, ActiveHostPressureEntry> = new Map();

// Aggregates connected-host pressure once so thread rows do one map lookup instead of
// subscribing three times each to configs and connection presentations.
const activeHostPressureByThreadAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  let hasConnected = false;
  for (const presentation of presentations.values()) {
    if (presentation.connection.phase === "connected") {
      hasConnected = true;
      break;
    }
  }
  if (!hasConnected) return EMPTY_HOST_PRESSURE;
  const configs = get(environmentServerConfigsAtom);
  let entries: Map<string, ActiveHostPressureEntry> | null = null;
  for (const [environmentId, config] of configs) {
    const pressure = config?.hostPressure;
    if (
      pressure === undefined ||
      presentations.get(environmentId)?.connection.phase !== "connected"
    ) {
      continue;
    }
    const rankedBy = hostPressureRanking(pressure);
    for (const candidate of pressure.heaviestAgents) {
      const threadId = candidate.threadId;
      if (threadId === null) continue;
      const key = `${environmentId}:${threadId}`;
      if (entries?.has(key)) continue;
      const agent = hostPressureCulprit(pressure, threadId);
      if (agent === null) continue;
      entries ??= new Map();
      entries.set(key, { agent, rankedBy });
    }
  }
  return entries ?? EMPTY_HOST_PRESSURE;
}).pipe(Atom.withLabel("mobile:active-host-pressure-by-thread"));

/** Set while the thread's agent is among the heaviest on a connected machine short on memory or CPU. */
export function useThreadHostPressureNote(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadHostPressureNote | null {
  const gt = useGT();
  const entry = useAtomValue(activeHostPressureByThreadAtom, (map) =>
    map.size === 0 ? null : (map.get(`${environmentId}:${threadId}`) ?? null),
  );
  if (entry === null) return null;
  const { agent, rankedBy } = entry;
  const usage = hostPressureAgentUsage(gt, agent, rankedBy);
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
  Dialog.alert(note.title, note.detail);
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
