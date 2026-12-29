import { useNavigation } from "@react-navigation/native";
import {
  availableScratchWorkspaceRoot,
  resolveSecondaryThreadEnvironment,
} from "@t3tools/client-runtime/operations/projects";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useMessages } from "gt-react-native";
import { useRef } from "react";

import { rootStackState } from "../../lib/root-stack-reset";
import { uuidv4 } from "../../lib/uuid";
import { useActiveNewTaskEnvironmentId } from "../../state/active-new-task";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { workspaceConnections } from "../../state/workspace";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { workspaceRoutesOf } from "../layout/workspace-overlay-routes";
import { resolveNewTaskScratchOption } from "../threads/new-task-project-selection";
import { alertNoScratchEnvironment, openScratchProject } from "../threads/openScratchProject";
import { useHardwareKeyboardCommand } from "./hardwareKeyboardCommands";

const COMMANDS = ["newTaskWithoutProject", "newTaskWithoutProjectSecondary"] as const;

/** Handles the no-project shortcuts everywhere. Render inside the workspace, whose panes it settles. */
export function NoProjectThreadCommands(props: {
  readonly onNotice: (title: string, description: string) => void;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const draftEnvironmentId = useActiveNewTaskEnvironmentId();
  const latestRequest = useRef<AbortController | null>(null);

  const activeRoute = () => {
    const state = rootStackState(navigation);
    return state?.routes[state.index];
  };

  // The machine of the thread or draft on screen, then the one a new task falls back to.
  const currentEnvironmentId = () => {
    const state = rootStackState(navigation);
    const page = workspaceRoutesOf(state?.routes.slice(0, state.index + 1) ?? []).workspace.at(-1);
    // A thread's own pages (ThreadFiles, ThreadTerminal) name its machine as `Thread` does.
    const params = page?.name.startsWith("Thread")
      ? (page.params as ReactNavigation.RootParamList["Thread"])
      : undefined;
    const threadEnvironmentId = [params?.environmentId].flat()[0];
    return threadEnvironmentId
      ? EnvironmentId.make(threadEnvironmentId)
      : (draftEnvironmentId ??
          appAtomRegistry.get(environmentProjects.projectsAtom)[0]?.environmentId ??
          null);
  };

  const resolveEnvironment = (secondaryModel: boolean) => {
    const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
    const canStart = (environment: (typeof environments)[number]) =>
      readEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope);
    const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const scratch = resolveNewTaskScratchOption({
      environments: environments.filter(canStart),
      serverConfigs,
      selectedEnvironmentId: currentEnvironmentId(),
    });
    const usualEnvironmentId = scratch?.ready ? scratch.environmentId : null;
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    const { environmentId, missed } = resolveSecondaryThreadEnvironment({
      environments,
      chosenEnvironmentId:
        secondaryModel && AsyncResult.isSuccess(preferences)
          ? (preferences.value.secondaryThreadEnvironmentId ?? null)
          : null,
      usualEnvironmentId,
      isReady: (environment) =>
        availableScratchWorkspaceRoot(
          environment.connectionState,
          serverConfigs.get(environment.environmentId),
        ) !== null && canStart(environment),
    });
    return {
      environmentId,
      label: environments.find((entry) => entry.environmentId === environmentId)?.environmentLabel,
      missedLabel: missed?.environmentLabel,
    };
  };

  const start = async (secondaryModel: boolean) => {
    latestRequest.current?.abort();
    const request = new AbortController();
    latestRequest.current = request;
    const { environmentId, label, missedLabel } = resolveEnvironment(secondaryModel);
    if (environmentId === null) {
      void alertNoScratchEnvironment();
      return;
    }
    const startRoute = activeRoute();
    // False once the user went elsewhere. Split view changes params, not the route.
    const isCurrent = () => {
      const route = activeRoute();
      return (
        !request.signal.aborted &&
        route?.key === startRoute?.key &&
        route?.params === startRoute?.params
      );
    };
    const project = await openScratchProject(environmentId, isCurrent);
    if (!project) return;
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          requestId: uuidv4(),
          environmentId: String(project.environmentId),
          projectId: String(project.id),
          ...(secondaryModel ? { secondaryModel } : {}),
        },
      },
    });
    if (missedLabel !== undefined && label !== undefined) {
      props.onNotice(
        m(msg`${{ machine: missedLabel }} is not available`),
        m(msg`Your thread opened on ${{ machine: label }} instead.`),
      );
    }
  };

  useHardwareKeyboardCommand(COMMANDS, (command) => {
    void start(command === "newTaskWithoutProjectSecondary");
  });
  return null;
}
