import { traceSections } from "@t3tools/client-runtime/server-diagnostics";
import { useGT } from "gt-react-native";

import { useTraceReadings } from "../../state/serverDiagnostics";
import {
  DiagnosticsListSection,
  DiagnosticsNote,
  DiagnosticsPage,
  useDiagnosticsText,
} from "./components/DiagnosticsPage";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

/** Failures, slow spans and logs from the trace files of every selected environment. */
export function SettingsServerTracesRouteScreen() {
  const gt = useGT();
  const text = useDiagnosticsText();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, scopeConfigPending } = useSettingsEnvironmentFilter();
  const { readings, refreshing, refresh } = useTraceReadings(
    selectedTargets.map(({ environmentId }) => environmentId),
  );
  const sections = traceSections(readings, text);
  return (
    <DiagnosticsPage
      title={gt`Traces`}
      menus={[environmentMenu]}
      refreshing={refreshing}
      onRefresh={refresh}
    >
      {sections.length === 0 ? (
        <DiagnosticsNote>
          {readings.length > 0 || scopeConfigPending
            ? gt`Loading…`
            : gt`Use the filter above to select a connected environment.`}
        </DiagnosticsNote>
      ) : (
        sections.map((section) => <DiagnosticsListSection key={section.key} section={section} />)
      )}
    </DiagnosticsPage>
  );
}
