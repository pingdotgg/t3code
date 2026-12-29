import { useAtomValue } from "@effect/atom-react";
import { versionControlDetails, versionControlRows } from "@t3tools/client-runtime/version-control";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { sourceControlEnvironment } from "../../state/sourceControl.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow } from "./controls.tsx";
import { EnvironmentMatrix } from "./EnvironmentMatrix.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { Mark } from "./SourceControlScreens.tsx";

/** Git and jj on every selected environment. A scan also finds new hosting tools and logins. */
export function VersionControlSection(props: {
  readonly environments: ReadonlyArray<SettingsTarget>;
}) {
  const m = useMessages();
  const environments = props.environments.map(({ environmentId, label, serverConfig }) => ({
    environmentId,
    label,
    machine: resolveEnvironmentMachineKind(serverConfig),
    online: true,
  }));
  const ids = environments.map(({ environmentId }) => environmentId);
  const discoveries = useAtomValue(sourceControlEnvironment.discoveries(ids));
  const rows = versionControlRows(environments, discoveries);
  const results = [...discoveries.values()];
  const scanning = results.some((result) => result.waiting);
  const failed = !scanning && results.some((result) => result._tag === "Failure");
  return (
    <EnvironmentMatrix
      title={m(msg("Version control"))}
      rows={rows}
      environments={environments}
      renderIcon={(row) => (
        <Mark mark={`vcs-${row.kind}`} fallback="arrow.triangle.branch" size={22} />
      )}
      note={() => null}
      onOpen={(row) => void showAlert(row.name, versionControlDetails(row, environments, m))}
      footer={
        failed
          ? m(msg("Could not scan the server environment"))
          : m(msg("Scan again after you install a tool or sign in on the server."))
      }
    >
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg("Scan again"))}
        busy={scanning}
        busyTitle={m(msg("Scanning…"))}
        spinner
        onPress={() => {
          for (const environmentId of ids) {
            appAtomRegistry.refresh(
              sourceControlEnvironment.discovery({ environmentId, input: {} }),
            );
          }
        }}
      />
    </EnvironmentMatrix>
  );
}
