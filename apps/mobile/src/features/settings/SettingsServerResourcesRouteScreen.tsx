import { useAtomRefresh } from "@effect/atom-react";
import { type StaticScreenProps, useIsFocused } from "@react-navigation/native";
import {
  formatHistoryWindowLabel,
  historySection,
  readingProblem,
  RESOURCE_HISTORY_WINDOWS,
  resourceChart,
  type ResourceMeasure,
  resourceSections,
  shouldShowResourceMonitorRetry,
} from "@t3tools/client-runtime/server-diagnostics";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResourceTelemetryHistory } from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useResourceReadings } from "../../state/serverDiagnostics";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import {
  DiagnosticsListSection,
  DiagnosticsNote,
  DiagnosticsPage,
  useDiagnosticsText,
} from "./components/DiagnosticsPage";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

const NO_HISTORY_ATOM = Atom.make(AsyncResult.initial<ResourceTelemetryHistory>()).pipe(
  Atom.withLabel("mobile:diagnostics:no-history"),
);

type Params = { readonly environmentId: EnvironmentId; readonly title: string };

/** One environment's use of its machine: over time, now, and by what. */
export function SettingsServerResourcesRouteScreen({ route }: StaticScreenProps<Params>) {
  const gt = useGT();
  const m = useMessages();
  const text = useDiagnosticsText();
  const { environmentId, title } = route.params;
  const { readings, refreshing, refresh } = useResourceReadings([environmentId]);
  const reading = readings[0];
  const snapshot = reading?.data ?? null;
  const problem = reading === undefined ? null : readingProblem(reading, m);
  const [measure, setMeasure] = useState<ResourceMeasure>("cpu");
  const [windowMs, setWindowMs] = useState<number>(RESOURCE_HISTORY_WINDOWS[1].windowMs);
  const period =
    RESOURCE_HISTORY_WINDOWS.find((option) => option.windowMs === windowMs) ??
    RESOURCE_HISTORY_WINDOWS[1];
  const historyAtom: Atom.Atom<AsyncResult.AsyncResult<ResourceTelemetryHistory, unknown>> =
    reading === undefined || reading.denied !== null
      ? NO_HISTORY_ATOM
      : serverEnvironment.resourceTelemetryHistory({ environmentId, input: period });
  // It is read again every few seconds, so only while the page is in front.
  const historyResult = useAtomValueWhileVisible(historyAtom, useIsFocused());
  const refreshHistory = useAtomRefresh(historyAtom);
  const history = AsyncResult.getOrElse(historyResult, () => null);
  const canRetry = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const retryMonitor = useAtomCommand(serverEnvironment.retryResourceTelemetry, {
    reportFailure: false,
  });
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    const result = await retryMonitor({ environmentId, input: {} });
    setRetrying(false);
    if (result._tag === "Success") {
      refresh();
      refreshHistory();
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not restart resource monitor`,
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? "",
      );
    }
  };

  const chart = history === null ? null : resourceChart(history, measure, text);
  const measures = { cpu: gt`CPU`, memory: gt`Memory`, disk: gt`Disk` };
  const sections = snapshot === null ? [] : resourceSections(snapshot, text);
  const needsRetry = shouldShowResourceMonitorRetry({
    nativeStatus: snapshot?.health.native.status ?? null,
    error: problem,
  });

  return (
    <DiagnosticsPage
      title={title}
      refreshing={refreshing}
      onRefresh={() => {
        refresh();
        refreshHistory();
      }}
    >
      {reading === undefined ? (
        <DiagnosticsNote>{gt`This environment is not connected.`}</DiagnosticsNote>
      ) : null}
      {problem === null ? null : (
        <SettingsSection>
          <ProblemRow title={gt`Could not read resources`} reason={problem} />
        </SettingsSection>
      )}
      {reading === undefined || reading.denied !== null ? null : (
        <SettingsSection title={gt`Resource timeline`} separated>
          <View
            key="chart"
            accessible
            accessibilityRole="image"
            accessibilityLabel={`${measures[measure]}, ${chart?.peak ?? gt`Loading…`}`}
            className="gap-2 px-4 pt-4 pb-3"
          >
            <View className="h-28 flex-row items-end gap-0.5">
              {chart?.heights.map((height, index) => (
                <View
                  // oxlint-disable-next-line react/no-array-index-key -- a bar is its place in time
                  key={index}
                  className="flex-1 rounded-t-sm bg-primary"
                  style={{ height: `${height * 100}%` }}
                />
              ))}
            </View>
            <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
              {chart?.peak ??
                (historyResult._tag === "Failure"
                  ? formatEnvironmentQueryError(historyResult.cause, m)
                  : gt`Loading…`)}
            </Text>
          </View>
          <SettingsSelectRow
            key="measure"
            label={gt({ context: "which measurement a chart shows" })`Show`}
            value={measures[measure]}
            actions={(["cpu", "memory", "disk"] as const).map((id) => ({
              id,
              title: measures[id],
              state: id === measure ? ("on" as const) : ("off" as const),
            }))}
            onSelect={(id) => setMeasure(id as ResourceMeasure)}
          />
          <SettingsSelectRow
            key="period"
            label={gt`Period`}
            value={formatHistoryWindowLabel(period.windowMs, text.locale, m)}
            actions={RESOURCE_HISTORY_WINDOWS.map((option) => ({
              id: String(option.windowMs),
              title: formatHistoryWindowLabel(option.windowMs, text.locale, m),
              state: option === period ? ("on" as const) : ("off" as const),
            }))}
            onSelect={(id) => setWindowMs(Number(id))}
          />
        </SettingsSection>
      )}
      {snapshot === null && reading?.isPending ? (
        <DiagnosticsNote>{gt`Loading…`}</DiagnosticsNote>
      ) : null}
      {sections.slice(0, 2).map((section) => (
        <DiagnosticsListSection key={section.key} section={section} />
      ))}
      {history === null ? null : <DiagnosticsListSection section={historySection(history, text)} />}
      {sections.slice(2).map((section) => (
        <DiagnosticsListSection key={section.key} section={section}>
          {section.key === "monitor" && needsRetry && canRetry ? (
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Retry monitor`}
              loading={retrying}
              onPress={() => void retry()}
            />
          ) : null}
        </DiagnosticsListSection>
      ))}
    </DiagnosticsPage>
  );
}
