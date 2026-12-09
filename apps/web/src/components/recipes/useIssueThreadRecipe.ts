import { useNavigate } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueRef } from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { useState } from "react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { issueEnvironment } from "~/state/issues";
import { environmentThreadShells } from "~/state/threads";

import { buildThreadRouteParams } from "../../threadRoutes";
import { linkedThreadsOf } from "../issue/issueAgent.logic";

import { writeHandoffToComposer } from "../pullRequest/usePullRequestActions";
import { toastManager } from "../ui/toast";
import { buildIssueThreadPrompt } from "./recipes.logic";
import { setPendingRecipe } from "./recipeStore";

export interface IssueThreadTarget {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
}

/** Azure DevOps is the tracker this recipe is written for; its prompt keeps the tracker read-only. */
export const offersIssueThreadRecipe = (tracker: string) => tracker === "azure-devops";

export const issueThreadTargetKey = ({ environmentId, reference }: IssueThreadTarget) =>
  `${environmentId}\u0000${reference.projectId}\u0000${reference.scope}\u0000${reference.key}`;

/**
 * The work-item recipe: a thread whose composer holds the item, its parent, acceptance criteria
 * and children, linked to the item once the prompt is sent. Nothing is written to the tracker.
 */
export function useIssueThreadRecipe() {
  const gt = useGT();
  const navigate = useNavigate();
  const newThread = useNewThreadHandler();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const startThread = async (target: IssueThreadTarget) => {
    const { environmentId, reference } = target;
    const read = await executeAtomQuery(
      appAtomRegistry,
      issueEnvironment.detail({ environmentId, input: reference }),
      { reportFailure: false },
    );
    if (read._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not read the work item")),
        description: m(msg("Try again once it loads.")),
      });
      return;
    }
    const detail = read.value;
    const childrenRead = await executeAtomQuery(
      appAtomRegistry,
      issueEnvironment.children({
        environmentId,
        input: {
          projectId: reference.projectId,
          tracker: reference.tracker,
          ...(reference.host === undefined ? {} : { host: reference.host }),
          scope: reference.scope,
          parentKeys: [reference.key],
        },
      }),
      { reportFailure: false },
    );
    const children =
      childrenRead._tag === "Success"
        ? (childrenRead.value.find((entry) => entry.parentKey === reference.key) ?? {
            parentKey: reference.key,
            tasks: [],
            hiddenCount: 0,
          })
        : null;
    const opened = await newThread(scopeProjectRef(environmentId, detail.projectId)).catch(
      () => null,
    );
    if (opened === null) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not open a thread")),
        description: m(msg("Try again from the project, or open a thread first.")),
      });
      return;
    }
    writeHandoffToComposer(opened.draftId, {
      prompt: buildIssueThreadPrompt({ ...detail, children }),
    });
    setPendingRecipe(scopeThreadRef(environmentId, opened.threadId), {
      linkIssue: {
        tracker: detail.tracker,
        host: detail.host,
        scope: detail.scope,
        key: detail.key,
        projectId: detail.projectId,
        url: detail.url,
        displayKey: detail.displayKey,
        title: detail.title,
      },
    });
    toastManager.add({
      type: "success",
      title: m(msg("Thread ready")),
      description: m(
        msg(
          "The work item is in the composer. Read it over, then send. Nothing is written to Azure DevOps.",
        ),
      ),
    });
  };

  // React Compiler cannot compile try/finally, so the busy flag clears through the promise.
  const start = async (target: IssueThreadTarget) => {
    if (busyKey !== null) return;
    setBusyKey(issueThreadTargetKey(target));
    await startThread(target).finally(() => setBusyKey(null));
  };

  /**
   * "Work on this": opens the item's most recently active thread here, or starts one from the
   * item when it has none.
   */
  const workOn = async (target: IssueThreadTarget & { readonly host: string }) => {
    const existing = linkedThreadsOf(
      appAtomRegistry.get(environmentThreadShells.quietThreadShellsAtom),
      { ...target.reference, host: target.host },
    ).find((thread) => thread.environmentId === target.environmentId);
    if (existing === undefined) return start(target);
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(existing.environmentId, existing.id)),
    });
    toastManager.add({
      type: "info",
      title: gt`Opened the item's thread`,
      description: gt`This item already has a linked thread, so no new one was started.`,
    });
  };

  return { start, workOn, busyKey };
}
