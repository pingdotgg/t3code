import {
  environmentLoadRows,
  environmentProcesses,
  processKey,
  processRow,
} from "@t3tools/client-runtime/server-diagnostics";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { useProcessReadings } from "../../state/serverDiagnostics.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Note } from "./controls.tsx";
import {
  DiagnosticsListRow,
  DiagnosticsListSection,
  DiagnosticsPage,
  useDiagnosticsText,
} from "./DiagnosticsPage.tsx";
import { useSettingsEnvironmentMenu, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";

/** What the selected environments' servers are busy with, and the way to what else they report. */
export function ServerDiagnosticsScreen() {
  const m = useMessages();
  const text = useDiagnosticsText();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, scopeConfigPending } = useSettingsScopeFilter();
  const { readings, refreshing, refresh } = useProcessReadings(
    selectedTargets.map(({ environmentId }) => environmentId),
  );
  const several = readings.length > 1;
  const processes = environmentProcesses(readings);

  return (
    <DiagnosticsPage
      title={m(msg("Server diagnostics"))}
      filters={environmentMenu.filters}
      refreshing={refreshing}
      onRefresh={refresh}
    >
      {readings.length === 0 ? (
        <Note key="empty">
          {scopeConfigPending
            ? m(msg("Loading…"))
            : m(msg("Use the filter above to select a connected environment."))}
        </Note>
      ) : (
        <>
          <GroupedSection
            key="environments"
            {...(several ? { title: m(msg("Environments")) } : {})}
          >
            {environmentLoadRows(readings, text).map((row) => (
              <DiagnosticsListRow
                key={row.key}
                row={row}
                onPress={
                  row.readable
                    ? () =>
                        navigation.push("ServerResources", {
                          environmentId: row.environmentId,
                          title: row.title,
                        })
                    : undefined
                }
              />
            ))}
          </GroupedSection>
          {readings.some(({ data }) => data !== null) ? (
            <DiagnosticsListSection
              key="processes"
              section={{
                key: "processes",
                title: m(msg("Processes")),
                empty: m(msg("No live descendant processes found.")),
                rows: processes.map((entry) => processRow(entry, several, text)),
              }}
              onPressRow={(key) => {
                const entry = processes.find(
                  ({ environmentId, process }) => processKey(environmentId, process) === key,
                );
                if (entry === undefined) return;
                navigation.push("ServerProcess", {
                  environmentId: entry.environmentId,
                  pid: entry.process.pid,
                  startTimeMs: entry.process.startTimeMs,
                  title: entry.name,
                });
              }}
            />
          ) : null}
          <GroupedSection key="more">
            <GroupedRow
              icon="waveform"
              title={m(msg("Traces"))}
              chevron
              onPress={() => navigation.push("ServerTraces")}
            />
            <GroupedRow
              icon="square.and.arrow.up"
              title={m(msg("OpenTelemetry export"))}
              chevron
              onPress={() => navigation.push("TelemetryExport")}
            />
          </GroupedSection>
        </>
      )}
    </DiagnosticsPage>
  );
}
