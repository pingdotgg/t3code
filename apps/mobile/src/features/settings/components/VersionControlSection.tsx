import { useAtomValue } from "@effect/atom-react";
import {
  type VersionControlRow,
  versionControlDetails,
  versionControlRows,
} from "@t3tools/client-runtime/version-control";
import { VERSION_CONTROL_ICONS } from "@t3tools/client-runtime/version-control-icons";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { appAtomRegistry } from "../../../state/atom-registry";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { SourceControlIcon } from "../../projects/SourceControlIcon";
import type { SettingsTarget } from "../settings-environment-filter";
import { EnvironmentMatrix } from "./EnvironmentMatrix";

/** Git and jj on every selected environment. A scan also finds new hosting tools and logins. */
export function VersionControlSection(props: { readonly environments: readonly SettingsTarget[] }) {
  const gt = useGT();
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
  const open = (row: VersionControlRow) =>
    Dialog.alert(row.name, versionControlDetails(row, environments, m));
  return (
    <EnvironmentMatrix
      title={gt`Version control`}
      rows={rows}
      environments={environments}
      renderIcon={(row) => (
        <SourceControlIcon
          icon={VERSION_CONTROL_ICONS[row.kind] ?? null}
          size={22}
          colorClassName="accent-icon"
        />
      )}
      note={() => null}
      onOpen={open}
      footer={
        failed
          ? gt`Could not scan the server environment`
          : gt`Scan again after you install a tool or sign in on the server.`
      }
    >
      <ListActionRow
        icon="arrow.clockwise"
        label={gt`Scan again`}
        loading={scanning}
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
