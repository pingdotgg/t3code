import { useAtomRefresh } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { ResourceTelemetryHistory } from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useAtomValueWhileVisible } from "../../lib/useAtomValueWhileVisible.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { useResourceReadings } from "../../state/serverDiagnostics.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ActionRow, Note, ValueRow } from "./controls.tsx";
import { DiagnosticsListSection, DiagnosticsPage, useDiagnosticsText } from "./DiagnosticsPage.tsx";
import { ProblemRow } from "./ProblemRow.tsx";

const CHART_HEIGHT = 112;

const NO_HISTORY_ATOM = Atom.make(AsyncResult.initial<ResourceTelemetryHistory>()).pipe(
  Atom.withLabel("nitro:diagnostics:no-history"),
);

/** One environment's use of its machine: over time, now, and by what. */
export function ServerResourcesScreen() {
  const m = useMessages();
  const theme = useTheme();
  const text = useDiagnosticsText();
  const { environmentId } = useRoute().params as SettingsRoutes["ServerResources"];
  const { readings, refreshing, refresh } = useResourceReadings([environmentId]);
  const reading = readings[0];
  const snapshot = reading?.data ?? null;
  const problem = reading === undefined ? null : readingProblem(reading, m);
  const allowed = reading !== undefined && reading.denied === null;
  const [measure, setMeasure] = useState<ResourceMeasure>("cpu");
  const [windowMs, setWindowMs] = useState<number>(RESOURCE_HISTORY_WINDOWS[1].windowMs);
  const period =
    RESOURCE_HISTORY_WINDOWS.find((option) => option.windowMs === windowMs) ??
    RESOURCE_HISTORY_WINDOWS[1];
  const historyAtom: Atom.Atom<AsyncResult.AsyncResult<ResourceTelemetryHistory, unknown>> = allowed
    ? serverEnvironment.resourceTelemetryHistory({ environmentId, input: period })
    : NO_HISTORY_ATOM;
  // It is read again every few seconds, so only while the page is in front.
  const historyResult = useAtomValueWhileVisible(historyAtom, useIsFocused());
  const refreshHistory = useAtomRefresh(historyAtom);
  const history = AsyncResult.getOrElse(historyResult, () => null);
  const canRetry = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.retryResourceTelemetry,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    setRetrying(false);
    if (result._tag === "Success") {
      refresh();
      refreshHistory();
    } else if (!isAtomCommandInterrupted(result)) {
      alert(
        m(msg("Could not restart resource monitor")),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? "",
      );
    }
  };

  const chart = history === null ? null : resourceChart(history, measure, text);
  const measures = {
    cpu: m(msg("CPU")),
    memory: m(msg("Memory")),
    disk: m(msg("Disk")),
  };
  const sections = snapshot === null ? [] : resourceSections(snapshot, text);
  const needsRetry = shouldShowResourceMonitorRetry({
    nativeStatus: snapshot?.health.native.status ?? null,
    error: problem,
  });
  const show = m(msg({ context: "which measurement a chart shows" })`Show`);

  const retryRow =
    needsRetry && canRetry ? (
      <ActionRow
        key="retry"
        title={m(msg("Retry monitor"))}
        busy={retrying}
        spinner
        onPress={() => void retry()}
      />
    ) : null;

  return (
    <DiagnosticsPage
      title={m(msg("Resources"))}
      subtitle={reading?.label}
      refreshing={refreshing}
      onRefresh={() => {
        refresh();
        refreshHistory();
      }}
    >
      {reading === undefined ? (
        <Note key="offline">{m(msg("This environment is not connected."))}</Note>
      ) : null}
      {problem === null ? null : (
        <GroupedSection key="problem">
          <ProblemRow title={m(msg("Failed"))} reason={problem} />
          {snapshot === null ? retryRow : null}
        </GroupedSection>
      )}
      {allowed ? (
        <GroupedSection key="timeline" title={m(msg("Resource timeline"))} separated>
          <View
            key="chart"
            layout={{
              gap: 8,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 16,
              paddingBottom: 12,
            }}
          >
            <View
              layout={{
                height: CHART_HEIGHT,
                flexDirection: "row",
                alignItems: "flex-end",
                gap: 2,
              }}
            >
              {chart?.heights.map((height, index) => (
                <View
                  // oxlint-disable-next-line react/no-array-index-key -- a bar is its place in time
                  key={index}
                  layout={{ flex: 1, height: height * CHART_HEIGHT }}
                  style={{ background: theme.primary, cornerRadius: 1 }}
                />
              ))}
            </View>
            <Text fontSize={14} color={theme.muted} numberOfLines={1}>
              {chart?.peak ??
                (historyResult._tag === "Failure"
                  ? m(msg("The environment request failed."))
                  : m(msg("Loading…")))}
            </Text>
          </View>
          <ValueRow
            key="measure"
            label={show}
            value={measures[measure]}
            chevron="down"
            menu={
              <MenuOverlay
                accessibilityTitle={show}
                items={(["cpu", "memory", "disk"] as const).map((id) => ({
                  id,
                  title: measures[id],
                  group: "measure",
                  on: id === measure,
                }))}
                onSelect={(id) => setMeasure(id as ResourceMeasure)}
              />
            }
          />
          <ValueRow
            key="period"
            label={m(msg("Period"))}
            value={formatHistoryWindowLabel(period.windowMs, text.locale, m)}
            chevron="down"
            menu={
              <MenuOverlay
                accessibilityTitle={m(msg("Period"))}
                items={RESOURCE_HISTORY_WINDOWS.map((option) => ({
                  id: String(option.windowMs),
                  title: formatHistoryWindowLabel(option.windowMs, text.locale, m),
                  group: "period",
                  on: option === period,
                }))}
                onSelect={(id) => setWindowMs(Number(id))}
              />
            }
          />
        </GroupedSection>
      ) : null}
      {snapshot === null && reading?.isPending ? (
        <Note key="loading">{m(msg("Loading…"))}</Note>
      ) : null}
      {sections.slice(0, 2).map((section) => (
        <DiagnosticsListSection key={section.key} section={section} />
      ))}
      {history === null ? null : (
        <DiagnosticsListSection key="history" section={historySection(history, text)} />
      )}
      {sections.slice(2).map((section) => (
        <DiagnosticsListSection key={section.key} section={section}>
          {section.key === "monitor" ? retryRow : null}
        </DiagnosticsListSection>
      ))}
    </DiagnosticsPage>
  );
}
