import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  refreshToolsEnvironment,
  type ToolsEnvironment,
  unreadToolsEnvironments,
} from "@t3tools/client-runtime/tools-matrix";
import { useGT, useMessages } from "gt-react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { SettingsSection } from "./components/SettingsSection";

/** The environments whose servers couldn't be read, each with a way to try again. */
export function UnreadToolsSection(props: {
  readonly environments: ReadonlyArray<ToolsEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  const unread = unreadToolsEnvironments(props.environments);
  if (unread.length === 0) return null;
  const named = props.environments.length > 1;
  return (
    <SettingsSection separated>
      {unread.map(({ environment, error, pending, title }) => (
        <MatrixListRow
          key={environment.environmentId}
          title={named ? environment.label : m(title)}
          note={{
            tone: "muted",
            text: [
              ...(named ? [m(title)] : []),
              errorDisplayMessage(error, m) ?? gt`The environment request failed.`,
            ].join("\n"),
          }}
          action={pending ? gt`Checking…` : gt`Try again`}
          disabled={pending}
          onPress={() => refreshToolsEnvironment(appAtomRegistry, serverEnvironment, environment)}
        />
      ))}
    </SettingsSection>
  );
}
