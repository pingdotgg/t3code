import { useNavigation } from "@react-navigation/native";
import {
  environmentLoadRows,
  environmentProcesses,
  processKey,
  processRow,
} from "@t3tools/client-runtime/server-diagnostics";
import { useGT } from "gt-react-native";

import { ListRow } from "../../components/ui/ListRow";
import { useProcessReadings } from "../../state/serverDiagnostics";
import {
  DiagnosticsListRow,
  DiagnosticsListSection,
  DiagnosticsNote,
  DiagnosticsPage,
  useDiagnosticsText,
} from "./components/DiagnosticsPage";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

/** What the selected environments' servers are busy with, and the way to what else they report. */
export function SettingsServerDiagnosticsRouteScreen() {
  const gt = useGT();
  const text = useDiagnosticsText();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, scopeConfigPending } = useSettingsEnvironmentFilter();
  const { readings, refreshing, refresh } = useProcessReadings(
    selectedTargets.map(({ environmentId }) => environmentId),
  );
  const several = readings.length > 1;
  const load = environmentLoadRows(readings, text);
  const processes = environmentProcesses(readings);
  const answered = readings.some(({ data }) => data !== null);

  return (
    <DiagnosticsPage
      title={gt`Server diagnostics`}
      menus={[environmentMenu]}
      refreshing={refreshing}
      onRefresh={refresh}
    >
      {readings.length === 0 ? (
        <DiagnosticsNote>
          {scopeConfigPending
            ? gt`Loading…`
            : gt`Use the filter above to select a connected environment.`}
        </DiagnosticsNote>
      ) : (
        <>
          <SettingsSection title={several ? gt`Environments` : undefined}>
            {load.map((row) => (
              <DiagnosticsListRow
                key={row.key}
                row={row}
                onPress={
                  row.readable
                    ? () =>
                        navigation.navigate("SettingsServerResources", {
                          environmentId: row.environmentId,
                          title: row.title,
                        })
                    : undefined
                }
              />
            ))}
          </SettingsSection>
          {answered ? (
            <DiagnosticsListSection
              section={{
                key: "processes",
                title: gt`Processes`,
                empty: gt`No live descendant processes found.`,
                rows: processes.map((entry) => processRow(entry, several, text)),
              }}
              onPressRow={(key) => {
                const entry = processes.find(
                  ({ environmentId, process }) => processKey(environmentId, process) === key,
                );
                if (entry === undefined) return;
                navigation.navigate("SettingsServerProcess", {
                  environmentId: entry.environmentId,
                  pid: entry.process.pid,
                  startTimeMs: entry.process.startTimeMs,
                  title: entry.name,
                });
              }}
            />
          ) : null}
          <SettingsSection>
            <ListRow
              icon="waveform"
              label={gt`Traces`}
              onPress={() => navigation.navigate("SettingsServerTraces")}
            />
            <ListRow
              icon="square.and.arrow.up"
              label={gt`OpenTelemetry export`}
              onPress={() => navigation.navigate("SettingsTelemetryExport")}
            />
          </SettingsSection>
        </>
      )}
    </DiagnosticsPage>
  );
}
