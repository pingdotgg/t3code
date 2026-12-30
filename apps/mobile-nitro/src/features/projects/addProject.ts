import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  canCreateProjectInEnvironment,
  findExistingAddProject,
  findLatestOpenThreadForProject,
  type OfferedSourceControlProviders,
} from "@t3tools/client-runtime/operations/projects";
import { appSignInTargetForRemote } from "@t3tools/client-runtime/source-control-clients";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import {
  type AtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { openUrl } from "../../platform/native.ts";
import { setComposerDraftText } from "../../state/composerDrafts.ts";
import { newChatDraftAtom, selectNewChatProject } from "../../state/newChat.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { sourceControlEnvironment } from "../../state/sourceControl.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { alert, showAlert } from "../../ui/uikit.ts";

/** Add project's screens sit in the Chats and Settings stacks, so they navigate by name. */
export type AnyStack = StackNavigationProp<Record<string, object | undefined>>;

/** A machine a project can be added on, with the server settings Add project reads. */
export interface AddProjectEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** `navigator.platform`-style, as the shared path helpers take it. */
  readonly platform: string;
  readonly baseDirectory: string | null;
  readonly newProjectsRoot: string | null;
  readonly connectionState: EnvironmentConnectionPhase;
  /** Why it cannot take a project now; null while connected. */
  readonly status: string | null;
  readonly ghqCloneLayout: boolean;
  readonly offeredSourceControlProviders: OfferedSourceControlProviders | undefined;
}

function platformFromOs(os: string | null | undefined): string {
  if (os === "windows") return "Win32";
  if (os === "darwin") return "MacIntel";
  if (os === "linux") return "Linux";
  return "";
}

export const addProjectEnvironmentsAtom = Atom.make((get) => {
  const enabled = get(workspaceConnections.environmentsAtom).filter(
    (environment) => environment.isEnabled,
  );
  const pinnedIds = new Set(
    enabled
      .filter((environment) => environment.isPinned)
      .map((environment) => environment.environmentId),
  );
  return orderPinnedEnvironmentsFirst(
    enabled
      .map((environment): AddProjectEnvironment => {
        const config = get(serverEnvironment.configValueAtom(environment.environmentId));
        return {
          environmentId: environment.environmentId,
          label: environment.environmentLabel,
          platform: platformFromOs(config?.environment.platform.os),
          baseDirectory: config?.settings.addProjectBaseDirectory ?? null,
          newProjectsRoot: config?.newProjectsRoot ?? null,
          connectionState: environment.connectionState,
          status: canCreateProjectInEnvironment(environment.connectionState)
            ? null
            : connectionStatusText(
                {
                  phase: environment.connectionState,
                  error: environment.connectionError,
                  traceId: environment.connectionErrorTraceId,
                },
                m,
              ),
          ghqCloneLayout: config?.settings.ghqCloneLayout === true,
          offeredSourceControlProviders: config?.settings.offeredSourceControlProviders,
        };
      })
      .toSorted((left, right) => left.label.localeCompare(right.label)),
    (item) => pinnedIds.has(item.environmentId),
  );
}).pipe(Atom.withLabel("nitro:add-project-environments"));

export function sortAddProjectEnvironmentsByLabel(
  environments: ReadonlyArray<AddProjectEnvironment>,
): ReadonlyArray<AddProjectEnvironment> {
  return environments.toSorted(
    (left, right) =>
      left.label.localeCompare(right.label) ||
      String(left.environmentId).localeCompare(String(right.environmentId)),
  );
}

export function failureMessage(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success") return null;
  const error = squashAtomCommandFailure(result);
  return (
    (error instanceof Error ? errorDisplayMessage(error, m) : null) ?? m(msg("An error occurred."))
  );
}

export const NOT_ARRIVED_MESSAGE = msg(
  "The project was created but has not reached this device yet. It will appear in the project list once the connection catches up.",
);

/**
 * Opens the new-thread draft on the added project, as apps/mobile opens its draft: back to the
 * draft that opened Add project, else from Settings into the Chats tab's draft.
 */
export function openNewChatOnProject(
  navigation: AnyStack,
  ref: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly prompt?: string;
  },
): void {
  // Every caller waited for the server, and the user may have opened another screen since.
  if (!navigation.isFocused()) return;
  const applyPrompt = () => {
    if (!ref.prompt) return;
    const draft = appAtomRegistry.get(newChatDraftAtom);
    if (draft !== null) {
      setComposerDraftText(`${ref.environmentId}:${draft.threadId}`, ref.prompt);
    }
  };
  const routes = navigation.getState().routes;
  if (routes.some((route) => route.name === "NewChat")) {
    selectNewChatProject(ref.environmentId, ref.projectId);
    applyPrompt();
    navigation.popTo("NewChat");
    return;
  }
  const firstAddProject = routes.findIndex((route) => route.name.startsWith("AddProject"));
  if (firstAddProject > 0) navigation.pop(routes.length - firstAddProject);
  openAppLink({ kind: "new-chat" });
  selectNewChatProject(ref.environmentId, ref.projectId);
  applyPrompt();
}

/**
 * When `path` already is a project on the environment, brings it back if archived, says so and
 * opens it. A clone's folder only counts when it holds the same repository; otherwise the clone
 * reports the folder occupied.
 */
export async function openExistingProject(
  navigation: AnyStack,
  environmentId: EnvironmentId,
  path: string,
  cloneRemoteUrl?: string,
  prompt?: string,
): Promise<boolean> {
  const existing = findExistingAddProject({
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    environmentId,
    path,
  });
  if (existing === null) return false;
  if (
    cloneRemoteUrl !== undefined &&
    existing.repositoryIdentity?.canonicalKey !==
      sourceControlClients.repositoryKeyFromRemote(cloneRemoteUrl)
  ) {
    return false;
  }
  const unarchived =
    existing.archivedAt == null ||
    (
      await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.update,
        {
          environmentId: existing.environmentId,
          input: { projectId: existing.id, archived: false },
        },
        { reportFailure: false },
      )
    )._tag === "Success";
  alert(
    m(msg("Project already exists")),
    unarchived
      ? existing.title
      : m(msg`${{ title: existing.title }} is still archived. Try again later.`),
  );
  if (!navigation.isFocused()) return true;
  const routes = navigation.getState().routes;
  const origin = routes.findLast((route) => !route.name.startsWith("AddProject"))?.name;
  if (!prompt && origin !== "NewChat" && origin !== "NewChatProject") {
    const latest = findLatestOpenThreadForProject({
      threads: appAtomRegistry.get(environmentThreadShells.visibleThreadShellsAtom),
      environmentId: existing.environmentId,
      projectId: existing.id,
      now: new Date().toISOString(),
    });
    if (latest !== null) {
      const firstAddProject = routes.findIndex((route) => route.name.startsWith("AddProject"));
      if (firstAddProject > 0) navigation.pop(routes.length - firstAddProject);
      openAppLink({ kind: "thread", environmentId: latest.environmentId, threadId: latest.id });
      return true;
    }
  }
  openNewChatOnProject(navigation, {
    environmentId: existing.environmentId,
    projectId: existing.id,
    ...(prompt ? { prompt } : {}),
  });
  return true;
}

/**
 * After a clone or publish, suggests installing the forge app on the repository's owner when the
 * server is signed in with it but the app does not reach the repository, as apps/mobile does.
 */
export async function suggestAppAccessForRemote(
  environmentId: EnvironmentId,
  remoteUrl: string,
): Promise<void> {
  const target = appSignInTargetForRemote(remoteUrl);
  if (target === null) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    sourceControlEnvironment.checkAppAccess,
    { environmentId, input: target.input },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag !== "Success" || result.value.status !== "not-covered") return;
  const owner = target.input.repository.split("/")[0] ?? target.input.repository;
  const index = await showAlert(
    m(msg`Give ${{ app: target.appSignIn.appName }} access to ${{ owner }}`),
    m(
      msg`It isn't installed there, so GitHub requests for ${{ repository: target.input.repository }} use your own login and its lower rate limit.`,
    ),
    [
      { title: m(msg("Not now")), style: "cancel" },
      { title: m(msg({ context: "verb, installs the GitHub app" })`Install`) },
    ],
  );
  if (index === 1) openUrl(target.appSignIn.installUrl);
}
