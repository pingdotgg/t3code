import {
  availableScratchWorkspaceRoot,
  resolveSecondaryThreadEnvironment,
} from "@t3tools/client-runtime/operations/projects";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import {
  activeNavigationRouteAtom,
  openNewChatWithDraft,
} from "../../navigation/rootNavigation.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { beginNewChatWithoutProject, newChatDraftAtom, newChatSeed } from "../../state/newChat.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { alert } from "../../ui/uikit.ts";
import { openScratchProject, reportScratchFailure } from "./scratchProject.ts";

let opening: AbortController | null = null;

/** The machine on screen, then New thread's, then the first one that can take a thread. */
function usualEnvironmentId(isReady: (environmentId: EnvironmentId) => boolean) {
  const route = appAtomRegistry.get(activeNavigationRouteAtom);
  const draft = route.name?.startsWith("NewChat") ? appAtomRegistry.get(newChatDraftAtom) : null;
  const candidates = [
    route.threadRef?.environmentId,
    draft?.secondaryModel ? null : draft?.environmentId,
    newChatSeed().environmentId,
    ...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.keys(),
  ];
  return candidates.find((id) => id != null && isReady(id)) ?? null;
}

/** Opens a new chat in the folder for threads without a project, from any screen. */
export async function startNewChatWithoutProject(options: {
  readonly secondaryModel: boolean;
}): Promise<void> {
  const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
  const isReady = (environmentId: EnvironmentId) =>
    availableScratchWorkspaceRoot(
      environments.find((entry) => entry.environmentId === environmentId)?.connectionState,
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
    ) !== null && readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { environmentId, missed } = resolveSecondaryThreadEnvironment({
    environments,
    chosenEnvironmentId: options.secondaryModel
      ? readPreferences().secondaryThreadEnvironmentId
      : null,
    usualEnvironmentId: usualEnvironmentId(isReady),
    isReady: (entry) => isReady(entry.environmentId),
  });
  if (environmentId === null) {
    alert(
      m(msg("Could not start without a project")),
      m(msg("No connected environment offers threads without a project.")),
    );
    return;
  }

  // Pressing either shortcut again replaces the one still opening.
  opening?.abort();
  const request = new AbortController();
  opening = request;
  const openDraftId = () => appAtomRegistry.get(newChatDraftAtom)?.threadId;
  const draftId = openDraftId();
  const route = appAtomRegistry.get(activeNavigationRouteAtom);
  const result = await openScratchProject(environmentId, request.signal);
  if (opening !== request) return;
  opening = null;
  // The user went elsewhere, or started another new chat, while the folder was opening.
  if (openDraftId() !== draftId || appAtomRegistry.get(activeNavigationRouteAtom) !== route) return;
  if (result._tag === "Failure") {
    reportScratchFailure(result);
    return;
  }
  beginNewChatWithoutProject(
    { environmentId: result.value.environmentId, projectId: result.value.id },
    options.secondaryModel,
  );
  openNewChatWithDraft();
  const opened = environments.find((entry) => entry.environmentId === environmentId);
  if (missed && opened) {
    alert(
      m(msg`${{ machine: missed.environmentLabel }} is not available`),
      m(msg`Your thread opened on ${{ machine: opened.environmentLabel }} instead.`),
    );
  }
}
