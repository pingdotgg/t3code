import type { StaticScreenProps } from "@react-navigation/native";
import {
  environmentProcesses,
  processDetailRows,
  processSignalProblem,
} from "@t3tools/client-runtime/server-diagnostics";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProcessSignal } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useProcessReadings } from "../../state/serverDiagnostics";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  DiagnosticsListRow,
  DiagnosticsNote,
  DiagnosticsPage,
  useDiagnosticsText,
} from "./components/DiagnosticsPage";
import { SettingsSection } from "./components/SettingsSection";

type Params = {
  readonly environmentId: EnvironmentId;
  readonly pid: number;
  readonly startTimeMs: number;
  readonly title: string;
};

/** How long a process that was asked to stop gets before the page looks again. */
const STOP_GRACE_MS = 1_500;

export function SettingsServerProcessRouteScreen({ route }: StaticScreenProps<Params>) {
  const gt = useGT();
  const m = useMessages();
  const text = useDiagnosticsText();
  const { environmentId, pid, startTimeMs, title } = route.params;
  const { readings, refreshing, refresh } = useProcessReadings([environmentId]);
  const canStop = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const signalProcess = useAtomCommand(serverEnvironment.signalProcess, { reportFailure: false });
  const [stopping, setStopping] = useState(false);
  // One that was asked and is still there can be forced.
  const [asked, setAsked] = useState(false);
  const reading = readings[0];
  const entry = environmentProcesses(readings).find(
    ({ process }) => process.pid === pid && process.startTimeMs === startTimeMs,
  );

  const send = async (signal: ServerProcessSignal) => {
    setStopping(true);
    const result = await signalProcess({ environmentId, input: { pid, startTimeMs, signal } });
    if (result._tag === "Failure") {
      setStopping(false);
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      Dialog.alert(gt`Could not stop ${{ name: title }}`, thrownErrorMessage(error, m) ?? "");
      return;
    }
    const problem = processSignalProblem(result.value, m);
    if (problem !== null && !problem.exited) {
      setStopping(false);
      Dialog.alert(gt`Could not stop ${{ name: title }}`, problem.reason);
      return;
    }
    if (problem === null) {
      await new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS));
      setAsked(true);
    }
    refresh();
    setStopping(false);
  };

  const confirmStop = () => {
    if (entry === undefined) return;
    const names = { name: title, environment: entry.environment };
    void Dialog.confirm({
      title: asked
        ? gt`Force stop ${{ name: names.name }} on ${{ environment: names.environment }}?`
        : gt`Stop ${{ name: names.name }} on ${{ environment: names.environment }}?`,
      message: asked
        ? gt`It ends at once, without saving its work.`
        : gt`An agent or terminal that uses it may fail.`,
      confirmText: asked ? gt`Force stop` : gt({ context: "verb, stops a process" })`Stop`,
      destructive: true,
      onConfirm: () => void send(asked ? "SIGKILL" : "SIGINT"),
    });
  };

  return (
    <DiagnosticsPage title={title} refreshing={refreshing && !stopping} onRefresh={refresh}>
      {entry === undefined ? (
        <DiagnosticsNote>
          {reading?.data
            ? gt`This process is no longer running.`
            : reading?.isPending
              ? gt`Loading…`
              : gt`This environment is not connected.`}
        </DiagnosticsNote>
      ) : (
        <>
          <SettingsSection>
            {processDetailRows(entry, text).map((row) => (
              <DiagnosticsListRow key={row.key} row={row} />
            ))}
          </SettingsSection>
          <SettingsSection
            footer={
              !canStop
                ? gt`This connection can’t stop processes.`
                : asked && !refreshing
                  ? gt`It was asked to stop and is still running.`
                  : undefined
            }
          >
            <ListActionRow
              icon="stop.fill"
              tone="danger"
              label={
                stopping || (asked && refreshing)
                  ? gt`Stopping…`
                  : asked
                    ? gt`Force stop`
                    : gt({ context: "verb, stops a process" })`Stop`
              }
              loading={stopping || (asked && refreshing)}
              disabled={!canStop}
              onPress={confirmStop}
            />
          </SettingsSection>
        </>
      )}
    </DiagnosticsPage>
  );
}
