import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

export function OpenProjectCoordinatorButton({
  projects,
}: {
  projects: readonly EnvironmentProject[];
}) {
  const gt = useGT();
  const m = useMessages();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const allowed = useEnvironmentsWithScope(projects, AuthOrchestrationOperateScope);
  const available = projects.filter(
    (project) =>
      !project.archivedAt &&
      configs.get(project.environmentId)?.environment.capabilities.projectCoordinator === true,
  );
  const selectDetail = useSelectWorkspaceDetail();
  const open = useAtomCommand(projectEnvironment.openCoordinator, { reportFailure: false });
  const [opening, setOpening] = useState(false);
  const first = available[0];
  if (!first) return null;
  const openCoordinator = async (project: EnvironmentProject) => {
    setOpening(true);
    const result = await open({
      environmentId: project.environmentId,
      input: { projectId: project.id },
    });
    setOpening(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not open project conversation`,
          error instanceof Error
            ? (errorDisplayMessage(error, m) ?? error.message)
            : gt`An error occurred.`,
        );
      }
      return;
    }
    selectDetail({
      name: "Thread",
      params: { environmentId: project.environmentId, threadId: result.value.threadId },
    });
  };
  if (projects.length > 1) {
    return (
      <ListFilterMenu
        label={gt`Open project conversation`}
        accessibilityLabel={gt`Open project conversation`}
        actions={available.map((project) => ({
          id: JSON.stringify([project.environmentId, project.id]),
          title: project.workspaceRoot,
          subtitle: configs.get(project.environmentId)?.environment.label ?? project.environmentId,
          attributes: { disabled: opening || !allowed.has(project.environmentId) },
        }))}
        onSelect={(id) => {
          const project = available.find(
            (entry) => JSON.stringify([entry.environmentId, entry.id]) === id,
          );
          if (project && allowed.has(project.environmentId)) void openCoordinator(project);
        }}
      />
    );
  }
  return (
    <Button
      size="compact"
      label={gt`Open project conversation`}
      loading={opening}
      disabled={!allowed.has(first.environmentId)}
      onPress={() => void openCoordinator(first)}
    />
  );
}
