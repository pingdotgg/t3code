import {
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
} from "@t3tools/client-runtime/workflows";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunSubject } from "@t3tools/contracts/workflow";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import type { WorkflowThreadOpen } from "./WorkflowStepCard.tsx";

/** What a subject is called in one line: its label, then its title when that says more. */
export function workflowSubjectLine(subject: WorkflowRunSubject): string {
  const label = workflowReferenceLabel(subject);
  return subject.title === "" || subject.title === label ? label : `${label} ${subject.title}`;
}

/** Pushes a step's or subject's thread: its own screen, or the linked thread sheet. */
export function useOpenWorkflowThread(mode: "push" | "replace" = "push") {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (target: WorkflowThreadOpen, title: string) => {
    if (target.kind === "linked") {
      const params = {
        viaEnvironmentId: target.viaEnvironmentId,
        environmentId: target.ref.environmentId,
        threadId: target.ref.threadId,
        label: target.label,
        title,
      };
      if (mode === "replace") navigation.replace("LinkedThread", params);
      else navigation.push("LinkedThread", params);
      return;
    }
    const params = { ...target.ref, title, subtitle: "" };
    if (mode === "replace") navigation.replace("Thread", params);
    else navigation.push("Thread", params);
  };
}

/** apps/mobile's useWorkflowSubjectOpener: a subject's own screen, or its web address. */
export function useWorkflowSubjectOpener(environmentId: EnvironmentId) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openThread = useOpenWorkflowThread();
  return (subject: WorkflowRunSubject): (() => void) | null => {
    const title = subject.title === "" ? workflowReferenceLabel(subject) : subject.title;
    const issue = workflowReferenceIssue(subject);
    if (issue !== null) {
      return () =>
        navigation.push("Issue", {
          environmentId,
          projectId: issue.projectId,
          tracker: issue.tracker,
          ...(issue.host === undefined ? {} : { host: issue.host }),
          scope: issue.scope,
          issueKey: issue.key,
          title,
          ...(subject.url ? { url: subject.url } : {}),
        });
    }
    const pullRequest = workflowReferencePullRequest(subject);
    if (pullRequest !== null) {
      return () =>
        navigation.push("PullRequest", {
          environmentId,
          projectId: pullRequest.projectId,
          repository: pullRequest.repository,
          number: pullRequest.number,
          ...(pullRequest.host === undefined ? {} : { host: pullRequest.host }),
          title,
        });
    }
    const threadId = workflowReferenceThreadId(subject);
    // A subject thread is always on the run's own environment, so it opens directly.
    if (threadId !== null) {
      const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
      return () => openThread({ kind: "direct", ref }, title);
    }
    const url = subject.url;
    return url === null ? null : () => openUrl(url);
  };
}
