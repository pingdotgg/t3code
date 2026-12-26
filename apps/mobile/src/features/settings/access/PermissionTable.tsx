import {
  type AccessEnvironment,
  permissionDetails,
  permissionRows,
} from "@t3tools/client-runtime/access-matrix";
import type { MatrixRow } from "@t3tools/client-runtime/environment-matrix";
import { useMessages } from "gt-react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { EnvironmentMatrix } from "../components/EnvironmentMatrix";

/** Every permission, with a check where it is granted: one column per environment. */
export function PermissionTable(props: {
  readonly title?: string;
  readonly environments: ReadonlyArray<AccessEnvironment>;
}) {
  const m = useMessages();
  const { environments } = props;
  return (
    <EnvironmentMatrix
      {...(props.title === undefined ? {} : { title: props.title })}
      rows={permissionRows(environments, m)}
      environments={environments}
      marks
      renderIcon={() => null}
      note={() => null}
      {...(environments.length === 1
        ? {}
        : {
            onOpen: (row: MatrixRow) =>
              Dialog.alert(row.name, permissionDetails(row, environments, m)),
          })}
    />
  );
}
