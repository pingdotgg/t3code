import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  checkoutLinkTargetKey,
  derivePhysicalProjectKey,
  suggestCheckoutLinks,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
} from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { msg, useGT } from "gt-react";
import { useState } from "react";

import { m as resolveMessage } from "../../i18n/messages";
import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { newProjectId } from "../../lib/utils";
import { withCheckoutLink, type SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { readProjects, useProjects, waitForProject } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

function reportLinkFailure(failureTitle: string, error: unknown) {
  console.error("Failed to link checkout", error);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: failureTitle,
      description:
        error instanceof Error
          ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
          : resolveMessage(msg("An error occurred.")),
    }),
  );
}

/** Resolves false, after reporting it, when the setting could not be saved. */
function saveCheckoutLink(
  checkoutKey: string,
  groupKey: string | null,
  failureTitle: string,
): Promise<boolean> {
  return persistClientSettingsUpdate((current) => ({
    ...current,
    sidebarProjectCheckoutLinks: withCheckoutLink(
      current.sidebarProjectCheckoutLinks,
      checkoutKey,
      groupKey,
    ),
  })).then(
    () => true,
    (error: unknown) => {
      reportLinkFailure(failureTitle, error);
      return false;
    },
  );
}

/** Parts a checkout that was linked to this project from another machine. */
export function UnlinkCheckoutButton({ checkoutKey, path }: { checkoutKey: string; path: string }) {
  const gt = useGT();
  const isLinked = useClientSettings(
    (settings) => settings.sidebarProjectCheckoutLinks[checkoutKey] !== undefined,
  );
  if (!isLinked) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => void saveCheckoutLink(checkoutKey, null, gt("Could not unlink folder"))}
      aria-label={gt("Unlink folder {path}", { path })}
    >
      {gt("Unlink", { $context: "verb, parts a linked folder from a project" })}
    </Button>
  );
}

/**
 * Copies of this project's folder on other machines, such as a synced drive: suggested when their
 * last folders match, or picked by hand. A link lets chat open each machine's paths on the other.
 */
export function ProjectCheckoutLinks({
  group,
  allMembers,
}: {
  group: SidebarProjectSnapshot;
  /** Every checkout, even when the page shows one machine's. */
  allMembers: ReadonlyArray<EnvironmentProject>;
}) {
  const gt = useGT();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const memberEnvironmentIds = new Set(allMembers.map((member) => member.environmentId));
  const candidates = environments.filter(
    (environment) =>
      environment.serverConfig != null && !memberEnvironmentIds.has(environment.environmentId),
  );
  const operable = useEnvironmentsWithScope(candidates, AuthOrchestrationOperateScope);
  const machines = candidates.filter((environment) => operable.has(environment.environmentId));
  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  const suggestions = suggestCheckoutLinks({
    members: allMembers,
    projects,
  }).filter((project) => !dismissed.has(derivePhysicalProjectKey(project)));

  const [machine, setMachine] = useState<EnvironmentId | null>(null);
  const [path, setPath] = useState("");
  const [isLinking, setIsLinking] = useState(false);
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const selectedMachine = machines.find((environment) => environment.environmentId === machine);

  const targetKey = checkoutLinkTargetKey(group.projectKey, allMembers);
  if (targetKey === null) return null;

  const link = (project: EnvironmentProject) =>
    saveCheckoutLink(derivePhysicalProjectKey(project), targetKey, gt("Could not link folder"));

  const linkFolder = async (environmentId: EnvironmentId, workspaceRoot: string) => {
    const failureTitle = gt("Could not link folder");
    const existing = findProjectByPath(
      readProjects().filter((project) => project.environmentId === environmentId),
      workspaceRoot,
    );
    if (existing) return link(existing);
    const projectId = newProjectId();
    const result = await createProject({
      environmentId,
      input: {
        projectId,
        title: group.displayName || inferProjectTitleFromPath(workspaceRoot),
        workspaceRoot,
        createWorkspaceRootIfMissing: false,
        defaultModelSelection: null,
      },
    });
    if (result._tag === "Failure") {
      reportLinkFailure(failureTitle, squashAtomCommandFailure(result));
      return false;
    }
    try {
      return await link(await waitForProject(scopeProjectRef(environmentId, projectId)));
    } catch (error) {
      reportLinkFailure(failureTitle, error);
      return false;
    }
  };

  return (
    <>
      {suggestions.map((project) => (
        <SettingsRow
          key={derivePhysicalProjectKey(project)}
          title={gt("Suggested: same folder on {machine}", {
            machine: labelOf(project.environmentId),
          })}
          description={project.workspaceRoot}
          control={
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => void link(project)}>
                {gt("Link", { $context: "verb, links a folder on another machine to a project" })}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  setDismissed(
                    (current) => new Set([...current, derivePhysicalProjectKey(project)]),
                  )
                }
              >
                {gt("Dismiss")}
              </Button>
            </div>
          }
        />
      ))}
      {machines.length > 0 ? (
        <SettingsRow
          title={gt("Link folder on another machine")}
          description={gt(
            "For a copy of this folder elsewhere, such as a synced drive. Paths in chat then open on whichever machine you're using.",
          )}
        >
          <form
            className="flex flex-col gap-2 pb-2 pt-1 @min-[36rem]/settings-row:flex-row"
            onSubmit={(event) => {
              event.preventDefault();
              const workspaceRoot = path.trim();
              if (selectedMachine === undefined || workspaceRoot.length === 0) return;
              setIsLinking(true);
              void linkFolder(selectedMachine.environmentId, workspaceRoot)
                .then((linked) => {
                  if (linked) setPath("");
                })
                .finally(() => setIsLinking(false));
            }}
          >
            <div className="sm:w-48">
              <Select
                disabled={isLinking}
                value={selectedMachine?.environmentId ?? null}
                onValueChange={(value) => setMachine(value as EnvironmentId | null)}
              >
                <SelectTrigger size="sm" aria-label={gt("Machine")}>
                  <SelectValue>
                    {selectedMachine ? selectedMachine.label : gt("Choose a machine")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  {machines.map((environment) => (
                    <SelectItem
                      hideIndicator
                      key={environment.environmentId}
                      value={environment.environmentId}
                    >
                      {environment.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="min-w-0 flex-1">
              <Input
                disabled={isLinking}
                size="sm"
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder={gt("Folder path on that machine")}
                aria-label={gt("Folder path on that machine")}
              />
            </div>
            <Button
              size="sm"
              type="submit"
              disabled={isLinking || selectedMachine === undefined || path.trim().length === 0}
            >
              {gt("Link", { $context: "verb, links a folder on another machine to a project" })}
            </Button>
          </form>
        </SettingsRow>
      ) : null}
    </>
  );
}
