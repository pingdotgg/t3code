import { useAtomValue } from "@effect/atom-react";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { useGT, useMessages } from "gt-react-native";

import { ListSection } from "../../components/ui/ListSection";
import { sandboxNameScriptAtom } from "../../state/preferences";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useNewTaskFlow } from "../threads/new-task-flow-provider";
import { sandboxSourceLabel, sandboxStatusLabel } from "./sandbox-presentation";
import { useSandboxConnections } from "./useSandboxActions";
import type { useNewTaskSandbox } from "./useNewTaskSandbox";

/**
 * Sandboxes as places to run a new thread, under the machines in the draft's environment
 * picker. Picking one wakes and connects it, then moves the draft into its workspace.
 */
export function NewTaskSandboxSection(props: {
  readonly sandbox: ReturnType<typeof useNewTaskSandbox>;
  readonly onPicked: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const flow = useNewTaskFlow();
  const { sandbox } = props;
  const connectionOf = useSandboxConnections();
  const sandboxNameScript = useAtomValue(sandboxNameScriptAtom);

  const { sandboxes } = sandbox;
  if (!sandboxes.length) return null;
  return (
    <ListSection title={gt`Sandboxes`}>
      {sandboxes.map((entry, index) => {
        const connection = connectionOf(entry);
        return (
          <SelectionRow
            key={entry.name}
            isFirst={index === 0}
            isLast={index === sandboxes.length - 1}
            icon="cube"
            title={displaySandboxName(entry.name, sandboxNameScript)}
            subtitle={[sandboxStatusLabel(entry, m), sandboxSourceLabel(entry)].join(" · ")}
            selected={
              connection.environmentId !== null &&
              connection.environmentId === flow.selectedEnvironmentId
            }
            disabled={!sandbox.canOperate || sandbox.busy}
            onPress={() =>
              void sandbox.openExisting(entry).then((opened) => {
                if (opened) props.onPicked();
              })
            }
          />
        );
      })}
    </ListSection>
  );
}
