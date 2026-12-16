import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueDetail, ThreadId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { newThreadId } from "~/lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { useProject } from "~/state/entities";
import { readEnvironment, readEnvironmentProviders } from "~/state/environments";
import { threadTitlesRead } from "~/state/orchestration";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { toastManager } from "../ui/toast";

export function useCreateIssueThread(
  environmentId: EnvironmentId,
  issue: IssueDetail,
  linkIssue: (threadId: ThreadId) => Promise<boolean>,
) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const projectRef = scopeProjectRef(environmentId, issue.projectId);
  const project = useProject(projectRef);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const [creating, setCreating] = useState(false);
  const [unlinkedThreadId, setUnlinkedThreadId] = useState<ThreadId | null>(null);
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const readTitles = useAtomCommand(threadTitlesRead, { reportFailure: false });

  const getOrCreateThread = async () => {
    if (!project) return;
    if (unlinkedThreadId) {
      // Only allocate another ID after the server confirms the previous thread is absent.
      const titles = await readTitles({ environmentId, input: { threadIds: [unlinkedThreadId] } });
      if (titles._tag === "Failure" || titles.value[unlinkedThreadId] !== undefined) {
        return unlinkedThreadId;
      }
      setUnlinkedThreadId(null);
    }
    const settings = readEnvironment(environmentId)?.serverConfig?.settings;
    const providers = readEnvironmentProviders(environmentId) ?? [];
    if (!settings) throw new Error(m(msg("The server refused it.")));
    const defaults = resolveProjectSettings(settings, project.id, project).settings;
    const { selection: modelSelection } = resolveNewThreadModelSelection({
      defaultSelection: resolveProjectDefaultProviderModelSelection(
        providers,
        settings,
        project.id,
        defaults.defaultModelSelection,
      ),
      fallbackSelection: settings.fallbackModelSelection,
      providers,
      settings,
      projectId: project.id,
      now: Date.now(),
    });
    if (!modelSelection) throw new Error(gt`No provider available`);

    const threadId = newThreadId();
    const result = await createThread({
      environmentId,
      input: {
        threadId,
        projectId: project.id,
        title: `${issue.displayKey} ${issue.title}`,
        modelSelection,
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandOutcomeUnknown(result)) setUnlinkedThreadId(threadId);
      throw squashAtomCommandFailure(result);
    }
    return threadId;
  };

  const createAndOpen = async () => {
    const threadId = await getOrCreateThread();
    if (!threadId) return;
    if (!(await linkIssue(threadId))) {
      setUnlinkedThreadId(threadId);
      return;
    }
    setUnlinkedThreadId(null);
    if (!createButtonRef.current) return;
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const create = () => {
    if (creating) return;
    setCreating(true);
    return createAndOpen()
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: m(msg("Could not create thread")),
          description: readableFailure(error, m(msg("The server refused it."))),
        });
      })
      .finally(() => setCreating(false));
  };

  return {
    available: issue.writable && project !== null && !project.archivedAt,
    creating,
    create,
    createButtonRef,
  };
}
