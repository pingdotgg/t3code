import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type HostPressureAgent,
  type ThreadId,
  hostPressureRanking,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, type useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { environmentPresentations } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import { hostPressureAgentUsage } from "../home/hostPressureAgentUsage";

export interface ThreadHostPressureNote {
  readonly title: string;
  readonly detail: string;
}

export interface HostPressureCulpritEntry {
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
}

const EMPTY_CULPRITS: ReadonlyMap<string, HostPressureCulpritEntry> = Object.freeze(new Map());

type EnvironmentPresentationsMap =
  typeof environmentPresentations.presentationsAtom extends Atom.Atom<infer T> ? T : never;

/** Maps `${environmentId}\0${threadId}` to its culprit entry only while a connected host is under severe pressure. */
export const hostPressureCulpritsByThreadAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  if (configs.size === 0) return EMPTY_CULPRITS;
  let presentations: EnvironmentPresentationsMap | null = null;
  let culprits: Map<string, HostPressureCulpritEntry> | null = null;
  for (const [environmentId, config] of configs) {
    const pressure = config.hostPressure;
    if (pressure === undefined || (pressure.memory !== "severe" && pressure.cpu !== "severe")) {
      continue;
    }
    if (pressure.heaviestAgents.length === 0) continue;
    if (presentations === null) {
      presentations = get(environmentPresentations.presentationsAtom);
    }
    if (presentations.get(environmentId)?.connection.phase !== "connected") continue;
    const rankedBy = hostPressureRanking(pressure);
    for (const agent of pressure.heaviestAgents) {
      const key = `${environmentId}\0${agent.threadId}`;
      culprits ??= new Map();
      if (!culprits.has(key)) {
        culprits.set(key, { agent, rankedBy });
      }
    }
  }
  return culprits ?? EMPTY_CULPRITS;
}).pipe(Atom.withLabel("mobile:host-pressure-culprits-by-thread"));

const resolveHostPressureText = ((
  strings: TemplateStringsArray,
  ...values: ReadonlyArray<unknown>
) =>
  m(
    (msg as (...args: ReadonlyArray<unknown>) => Parameters<typeof m>[0])(strings, ...values),
  )) as unknown as ReturnType<typeof useGT>;

/** Set while the thread's agent is among the heaviest on a connected machine short on memory or CPU. */
export function useThreadHostPressureNote(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadHostPressureNote | null {
  const culprit = useAtomValue(hostPressureCulpritsByThreadAtom, (map) =>
    map.size === 0 ? null : (map.get(`${environmentId}\0${threadId}`) ?? null),
  );
  if (culprit === null) return null;
  const usage = hostPressureAgentUsage(resolveHostPressureText, culprit.agent, culprit.rankedBy);
  return culprit.rankedBy === "memory"
    ? {
        title: m(msg`Memory is slowing agents down`),
        detail: m(
          msg`Using ${{ usage }} while memory is slowing agents down. Stopping it helps the rest.`,
        ),
      }
    : {
        title: m(msg`Machine overloaded`),
        detail: m(
          msg`Using ${{ usage }} while this machine is overloaded. Stopping it helps the rest.`,
        ),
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
