import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { type M, useMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { SidebarProjectGroupMember } from "../sidebarProjectGrouping";
import { useProjectOrganizationEnvironmentIds, useProjects } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

export type ProjectGroupUpdate = Partial<{
  title: string;
  faviconPath: string | null;
  projectIcon: ProjectIconOverride | null;
  pinned: boolean;
  archived: boolean;
}>;

type ProjectGroupMember = Pick<
  SidebarProjectGroupMember,
  "environmentId" | "id" | "environmentLabel"
>;

function shownEnvironmentLabel(member: ProjectGroupMember): string | null {
  return readEnvironment(member.environmentId)?.displayLabel ?? member.environmentLabel;
}

/**
 * Writes one update to each checkout of a project, one machine at a time, and
 * reports the first failure as a toast. Every machine must be connected first.
 */
export function useProjectGroupUpdate() {
  const m = useMessages();
  const organizableEnvironmentIds = useProjectOrganizationEnvironmentIds();
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });

  const updateProjectGroup = async <TMember extends ProjectGroupMember>(
    members: ReadonlyArray<TMember>,
    input: ProjectGroupUpdate | ((member: TMember) => ProjectGroupUpdate),
    failureTitle: string,
  ): Promise<AtomCommandResult<void, unknown>> => {
    const denied = checkProjectAccess(members, failureTitle, m);
    if (denied) return denied;
    const unavailable = checkProjectConnection(members, failureTitle, m);
    if (unavailable) return unavailable;
    for (const member of members) {
      // Access can be revoked between writes.
      const revoked = checkProjectAccess([member], failureTitle, m);
      if (revoked) return revoked;
      const result = mapAtomCommandResult(
        await updateProject({
          environmentId: member.environmentId,
          input: {
            projectId: member.id,
            ...(typeof input === "function" ? input(member) : input),
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        const environment = shownEnvironmentLabel(member);
        reportProjectFailure(
          members.length > 1
            ? environment == null
              ? m(msg`${{ title: failureTitle }} on the current environment`)
              : m(msg`${{ title: failureTitle }} on ${{ environment }}`)
            : failureTitle,
          result,
          m,
        );
        return result;
      }
    }
    return AsyncResult.success(undefined);
  };

  /** Older servers drop pin and archive, so their projects do not offer them. */
  const canOrganizeProjectGroup = (members: ReadonlyArray<ProjectGroupMember>) =>
    members.every((member) => organizableEnvironmentIds.has(member.environmentId));

  return { updateProjectGroup, canOrganizeProjectGroup };
}

/** Pin state for a project group, shared by every list that can pin or unpin a project. */
export function useProjectPin() {
  const m = useMessages();
  const { updateProjectGroup, canOrganizeProjectGroup } = useProjectGroupUpdate();
  const environments = [...new Set(useProjects().map((project) => project.environmentId))].map(
    (environmentId) => ({ environmentId }),
  );
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  type PinnableGroup = {
    readonly memberProjects: ReadonlyArray<ProjectGroupMember>;
    readonly pinned: boolean;
  };
  const canPinProjectGroup = (group: PinnableGroup) =>
    canOrganizeProjectGroup(group.memberProjects) &&
    group.memberProjects.every((member) => operableEnvironmentIds.has(member.environmentId));
  const setProjectGroupPinned = (group: PinnableGroup, pinned: boolean) => {
    void updateProjectGroup(
      group.memberProjects,
      { pinned },
      pinned ? m(msg("Failed to pin project")) : m(msg("Failed to unpin project")),
    );
  };
  return {
    canPinProjectGroup,
    setProjectGroupPinned,
    toggleProjectGroupPin: (group: PinnableGroup) => setProjectGroupPinned(group, !group.pinned),
  };
}

/** Reports the first member this connection cannot change, and returns that failure. */
export function checkProjectAccess(
  members: ReadonlyArray<ProjectGroupMember>,
  failureTitle: string,
  m: M,
): AtomCommandResult<void, unknown> | null {
  const denied = members.find(
    (member) => !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
  );
  if (!denied) return null;
  const environment = shownEnvironmentLabel(denied);
  return failWith(
    failureTitle,
    environment == null
      ? m(msg("This connection cannot change projects in this environment."))
      : m(msg`This connection cannot change projects in ${{ environment }}.`),
    m,
  );
}

/** Reports the first member whose machine is not connected, and returns that failure. */
export function checkProjectConnection(
  members: ReadonlyArray<ProjectGroupMember>,
  failureTitle: string,
  m: M,
): AtomCommandResult<void, unknown> | null {
  const unavailable = members.find((member) => {
    const environment = readEnvironment(member.environmentId);
    return environment?.connection.phase !== "connected" || !environment.serverConfig;
  });
  if (!unavailable) return null;
  const environment = shownEnvironmentLabel(unavailable);
  return failWith(
    failureTitle,
    environment == null
      ? m(msg("Connect the selected environment and try again."))
      : m(msg`Connect ${{ environment }} and try again.`),
    m,
  );
}

export function reportProjectFailure(
  title: string,
  result: AtomCommandResult<unknown, unknown>,
  m: M,
) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

function failWith(title: string, message: string, m: M): AtomCommandResult<void, unknown> {
  const result = AsyncResult.failure<void, Error>(Cause.fail(new Error(message)));
  reportProjectFailure(title, result, m);
  return result;
}
