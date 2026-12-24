import { traceSections } from "@t3tools/client-runtime/server-diagnostics";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { useTraceReadings } from "../../state/serverDiagnostics.ts";
import { Note } from "./controls.tsx";
import { DiagnosticsListSection, DiagnosticsPage, useDiagnosticsText } from "./DiagnosticsPage.tsx";
import { useSettingsEnvironmentMenu, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";

/** Failures, slow spans and logs from the trace files of every selected environment. */
export function ServerTracesScreen() {
  const m = useMessages();
  const text = useDiagnosticsText();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, scopeConfigPending } = useSettingsScopeFilter();
  const { readings, refreshing, refresh } = useTraceReadings(
    selectedTargets.map(({ environmentId }) => environmentId),
  );
  const sections = traceSections(readings, text);
  return (
    <DiagnosticsPage
      title={m(msg("Traces"))}
      filters={environmentMenu.filters}
      refreshing={refreshing}
      onRefresh={refresh}
    >
      {sections.length === 0 ? (
        <Note key="empty">
          {readings.length > 0 || scopeConfigPending
            ? m(msg("Loading…"))
            : m(msg("Use the filter above to select a connected environment."))}
        </Note>
      ) : (
        sections.map((section) => <DiagnosticsListSection key={section.key} section={section} />)
      )}
    </DiagnosticsPage>
  );
}
