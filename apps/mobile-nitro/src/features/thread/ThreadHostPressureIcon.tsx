import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { hostPressureCulprit, hostPressureRanking } from "@t3tools/contracts/resourceTelemetry";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { hostPressureAgentUsage } from "../home/hostPressureAgentUsage.ts";

export interface ThreadHostPressureNote {
  readonly title: string;
  readonly detail: string;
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
  const usage = hostPressureAgentUsage(m, agent, rankedBy);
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
  alert(note.title, note.detail);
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
