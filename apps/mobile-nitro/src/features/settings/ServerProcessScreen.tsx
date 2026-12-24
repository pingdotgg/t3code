import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  environmentProcesses,
  processDetailRows,
  processSignalProblem,
} from "@t3tools/client-runtime/server-diagnostics";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { ServerProcessSignal } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { useProcessReadings } from "../../state/serverDiagnostics.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { alert, confirm } from "../../ui/uikit.ts";
import { ActionRow, Note } from "./controls.tsx";
import { DiagnosticsListRow, DiagnosticsPage, useDiagnosticsText } from "./DiagnosticsPage.tsx";

/** How long a process that was asked to stop gets before the page looks again. */
const STOP_GRACE_MS = 1_500;

export function ServerProcessScreen() {
  const m = useMessages();
  const text = useDiagnosticsText();
  const params = useRoute().params as SettingsRoutes["ServerProcess"];
  const { environmentId, pid, startTimeMs, title } = params;
  const { readings, refreshing, refresh } = useProcessReadings([environmentId]);
  const canStop = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const [stopping, setStopping] = useState(false);
  // One that was asked and is still there can be forced.
  const [asked, setAsked] = useState(false);
  const reading = readings[0];
  const entry = environmentProcesses(readings).find(
    ({ process }) => process.pid === pid && process.startTimeMs === startTimeMs,
  );
  const busy = stopping || (asked && refreshing);
  const failed = m(msg`Could not stop ${{ name: title }}`);

  const send = async (signal: ServerProcessSignal) => {
    setStopping(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.signalProcess,
      { environmentId, input: { pid, startTimeMs, signal } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      setStopping(false);
      if (isAtomCommandInterrupted(result)) return;
      alert(failed, errorDisplayMessage(squashAtomCommandFailure(result), m) ?? "");
      return;
    }
    const problem = processSignalProblem(result.value, m);
    if (problem !== null && !problem.exited) {
      setStopping(false);
      alert(failed, problem.reason);
      return;
    }
    if (problem === null) {
      await new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS));
      setAsked(true);
    }
    refresh();
    setStopping(false);
  };

  const confirmStop = async () => {
    if (entry === undefined) return;
    const { environment } = entry;
    const confirmed = await confirm({
      title: asked
        ? m(msg`Force stop ${{ name: title }} on ${{ environment }}?`)
        : m(msg`Stop ${{ name: title }} on ${{ environment }}?`),
      message: asked
        ? m(msg("It ends at once, without saving its work."))
        : m(msg("An agent or terminal that uses it may fail.")),
      confirmText: asked
        ? m(msg("Force stop"))
        : m(msg({ context: "verb, stops a process" })`Stop`),
      destructive: true,
    });
    if (confirmed) await send(asked ? "SIGKILL" : "SIGINT");
  };

  const stopTitle = asked
    ? m(msg("Force stop"))
    : m(msg({ context: "verb, stops a process" })`Stop`);
  const footer = !canStop
    ? m(msg("This connection can’t stop processes."))
    : asked && !busy
      ? m(msg("It was asked to stop and is still running."))
      : undefined;
  return (
    <DiagnosticsPage
      title={title}
      subtitle={reading?.label}
      refreshing={refreshing && !busy}
      onRefresh={refresh}
    >
      {entry === undefined ? (
        <Note key="gone">
          {reading?.data
            ? m(msg("This process is no longer running."))
            : reading?.isPending
              ? m(msg("Loading…"))
              : m(msg("This environment is not connected."))}
        </Note>
      ) : (
        <>
          <GroupedSection key="details">
            {processDetailRows(entry, text).map((row) => (
              <DiagnosticsListRow key={row.key} row={row} />
            ))}
          </GroupedSection>
          <GroupedSection key="stop" {...(footer === undefined ? {} : { footer })}>
            <ActionRow
              icon="stop.fill"
              title={stopTitle}
              busyTitle={stopTitle}
              busy={busy}
              spinner
              destructive
              disabled={!canStop}
              onPress={() => void confirmStop()}
            />
          </GroupedSection>
        </>
      )}
    </DiagnosticsPage>
  );
}
