import { useUiTranslation } from "~/hooks/useUiTranslation";
import { useAtomCommand } from "~/state/use-atom-command";
import { findProjectForChangeRequest } from "@t3tools/client-runtime/change-request-links";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestAction,
  PullRequestDetail,
  PullRequestMergeMethod,
  PullRequestRef,
  PullRequestSummary,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, select, useMessages } from "gt-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  capitalizeTerm,
  sourceControlClients,
  type ChangeRequestTerminology,
} from "@t3tools/client-runtime/source-control-clients";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { parseUrl } from "@t3tools/shared/url";
import { useClientSettings, useEnvironmentSettings } from "~/hooks/useSettings";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { buildPhysicalToLogicalProjectKeyMap } from "~/sidebarProjectGrouping";
import { useProjects, useServerConfigs } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { usePreparePullRequestThreadAction } from "~/state/sourceControlActions";
import { trackPendingDraftCheckout } from "~/lib/draftWorkspaceDefaults";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { pullRequestEnvironment } from "~/state/pullRequests";

import { toastManager } from "../ui/toast";
import { offHeadPullRequestCheckoutToast } from "./pullRequestCheckoutToast";
import {
  checkoutFailureDescription,
  appendHandoff,
  mergeHeadPin,
  readableFailure,
} from "./pullRequestDetail.logic";
import { pullRequestEntryKey, type EnvironmentPullRequestEntry } from "./pullRequestList.logic";

import { changeRequestTermKind } from "./changeRequestTerm";

export function usePullRequestDefaultMergeMethodResolver(
  environmentId: EnvironmentId,
  fallbackProjectId: ProjectId | null,
  reference?: Pick<PullRequestRef, "repository" | "number" | "target">,
) {
  const projects = useProjects();
  const supportsWebTargets =
    useServerConfigs().get(environmentId)?.environment.capabilities.pullRequestWebTargets === true;
  const origin = parseUrl(reference?.target?.origin ?? "");
  const projectId =
    (origin !== null && reference?.target !== undefined
      ? findProjectForChangeRequest(
          projects
            .filter((project) => project.environmentId === environmentId)
            .toSorted(
              (left, right) =>
                Number(right.id === fallbackProjectId) - Number(left.id === fallbackProjectId),
            ),
          {
            host: origin.hostname,
            ...(origin.port === "" ? {} : { authority: origin.host }),
            repository: reference.repository,
            repositoryUrl: origin.origin,
            number: reference.number,
          },
          reference.target.provider,
          () => supportsWebTargets,
        )?.id
      : undefined) ?? fallbackProjectId;
  const projectDefault = useEnvironmentSettings(
    environmentId,
    (settings) => resolveProjectSettings(settings, projectId).settings.pullRequestMergeMethod,
  );
  const legacyOverrides = useClientSettings((settings) => settings.pullRequestMergeMethodOverrides);
  const grouping = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return () => {
    if (projectDefault != null) return projectDefault;
    if (Object.keys(legacyOverrides).length === 0) return undefined;
    const project = projects.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
    );
    if (!project) return undefined;
    const key =
      buildPhysicalToLogicalProjectKeyMap({
        projects,
        settings: grouping,
        primaryEnvironmentId,
      }).get(derivePhysicalProjectKey(project)) ??
      deriveLogicalProjectKeyFromSettings(project, grouping);
    return legacyOverrides[key];
  };
}

const actionSuccessLabels: Record<PullRequestAction, string> = {
  merge: "Merge requested",
  ready: "Marked ready for review",
  draft: "Converted to draft",
  close: "{title} closed",
  reopen: "{title} reopened",
  "update-branch": "Branch updated with the base branch",
  "enable-auto-merge": "Auto-merge enabled",
  "disable-auto-merge": "Auto-merge disabled",
  revert: "Revert {term} opened",
  "delete-branch": "Branch deleted",
  "approve-workflows": "Workflows approved",
};

const actionFailureLabels: Record<PullRequestAction, string> = {
  merge: "Could not merge this {term}",
  ready: "Could not mark this ready for review",
  draft: "Could not convert this to a draft",
  close: "Could not close this {term}",
  reopen: "Could not reopen this {term}",
  "update-branch": "Could not update this branch",
  "enable-auto-merge": "Could not enable auto-merge",
  "disable-auto-merge": "Could not disable auto-merge",
  revert: "Could not open a revert {term}",
  "delete-branch": "Could not delete this branch",
  "approve-workflows": "Could not approve workflows",
};

const actionFailureHints: Record<PullRequestAction, string> = {
  merge:
    "The host refused the merge. Check that you have write access, that the checks it requires have passed, and that the branch is not conflicting.",
  ready: "The host refused it. Check that you have write access to this repository.",
  draft: "The host refused it. Check that you have write access to this repository.",
  close: "The host refused it. Check that you have write access, or that you opened it.",
  reopen:
    "The host refused it. Check that you have write access, and that the branch still exists.",
  "update-branch":
    "The host refused it. Check that you have write access, and that the base branch has not diverged in a way the host cannot merge.",
  "enable-auto-merge":
    "The host refused it. Check that auto-merge is enabled for this repository and that you have write access.",
  "disable-auto-merge": "The host refused it. Check that you have write access to this repository.",
  revert:
    "The host refused it. Check that you have write access and that this {term} was merged on the host.",
  "delete-branch":
    "The host refused it. Check that you have write access to the source repository and that the branch has not moved since this page loaded.",
  "approve-workflows":
    "The host refused it. Check that you have Actions write access and that these workflow runs are still awaiting approval.",
};

export function pullRequestActionReference({
  projectId,
  host,
  target,
  repository,
  number,
}: PullRequestRef): PullRequestRef {
  return { projectId, host, target, repository, number };
}

export function usePullRequestActionRunner({
  environmentId,
  reference,
  headSha,
  terminology,
  onSuccess,
  onFailure,
  resolveMergeMethod,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef | null;
  /** The head on screen, which a merge is pinned to. */
  headSha?: string | undefined;
  onFailure?: (action: PullRequestAction) => void;
  terminology: ChangeRequestTerminology;
  onSuccess?: (action: PullRequestAction, reply: PullRequestSummary | undefined) => void;
  /** Resolve repository settings on click to avoid per-row reads. */
  resolveMergeMethod?: (detail: PullRequestDetail) => PullRequestMergeMethod;
}) {
  const t = useUiTranslation();
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, {
    reportFailure: false,
  });
  const pendingRef = useRef(new Map<string, PullRequestAction>());
  const [pendingActions, setPendingActions] = useState<ReadonlyMap<string, PullRequestAction>>(
    () => new Map(),
  );
  const actionKey =
    reference === null
      ? null
      : JSON.stringify([
          environmentId,
          reference.projectId,
          reference.host ?? null,
          reference.target?.provider ?? null,
          reference.target?.origin ?? null,
          reference.repository,
          reference.number,
        ]);
  const pendingAction = actionKey === null ? null : (pendingActions.get(actionKey) ?? null);
  const actionPending = pendingAction !== null;

  const perform = async (action: PullRequestAction, method?: PullRequestMergeMethod) => {
    if (actionKey === null || reference === null || pendingRef.current.has(actionKey)) return;
    pendingRef.current.set(actionKey, action);
    setPendingActions(new Map(pendingRef.current));
    const result = await runAction({
      environmentId,
      input: {
        ...reference,
        action,
        ...mergeHeadPin(action, headSha),
        ...(method ? { mergeMethod: method } : resolveMergeMethod ? { resolveMergeMethod } : {}),
      },
    });
    pendingRef.current.delete(actionKey);
    setPendingActions(new Map(pendingRef.current));
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: t(actionFailureLabels[action], {
          term: t(terminology.singular),
          title: t(capitalizeTerm(terminology.singular)),
        }),
        description: readableFailure(
          squashAtomCommandFailure(result),
          t(actionFailureHints[action], {
            term: t(terminology.singular),
            title: t(capitalizeTerm(terminology.singular)),
          }),
        ),
      });
      onFailure?.(action);
      return;
    }
    toastManager.add({
      type: "success",
      title: t(actionSuccessLabels[action], {
        term: t(terminology.singular),
        title: t(capitalizeTerm(terminology.singular)),
      }),
    });
    onSuccess?.(action, result.value);
  };

  return { actionPending, pendingAction, perform };
}

export function usePullRequestCloseBatch(
  onClosed: (entry: EnvironmentPullRequestEntry, reply: PullRequestSummary | undefined) => void,
) {
  const t = useUiTranslation();
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, { reportFailure: false });
  const pending = useRef(new Set<string>());
  const [closingKeys, setClosingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const close = async (entries: readonly EnvironmentPullRequestEntry[]) => {
    const batch = entries.filter((entry) => {
      const key = pullRequestEntryKey(entry);
      if (entry.state !== "open" || pending.current.has(key)) return false;
      pending.current.add(key);
      return true;
    });
    if (batch.length === 0) return;
    setClosingKeys(new Set(pending.current));
    const failures: string[] = [];
    const outcomes = await Promise.all(
      batch.map(async (entry) => {
        const result = await runAction({
          environmentId: entry.environmentId,
          input: {
            ...pullRequestActionReference(entry),
            action: "close",
          },
        });
        pending.current.delete(pullRequestEntryKey(entry));
        setClosingKeys(new Set(pending.current));
        if (result._tag === "Failure") {
          failures.push(
            `#${entry.number}: ${readableFailure(squashAtomCommandFailure(result), t(actionFailureHints.close, { term: t(sourceControlClients.get(entry.provider).changeRequest.singular) }))}`,
          );
          return;
        }
        onClosed(entry, result.value);
        return true;
      }),
    );
    const closed = outcomes.filter(Boolean).length;
    toastManager.add({
      type: failures.length > 0 ? "error" : "success",
      title:
        failures.length > 0
          ? t(
              batch.length === 1
                ? "Closed {count} of {total} pull request"
                : "Closed {count} of {total} pull requests",
              { count: closed, total: batch.length },
            )
          : t(closed === 1 ? "Closed {count} pull request" : "Closed {count} pull requests", {
              count: closed,
            }),
      ...(failures.length > 0 ? { description: failures.slice(0, 3).join("\n") } : {}),
    });
  };
  return { close, closingKeys };
}

export interface PullRequestThreadTask {
  prompt: string;
  reviewComments?: ReadonlyArray<ReviewCommentContext>;
}

export function writeHandoffToComposer(
  target: ScopedThreadRef | DraftId,
  task: PullRequestThreadTask,
) {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  const next = appendHandoff(
    { prompt: draft?.prompt ?? "", reviewComments: draft?.reviewComments ?? [] },
    task,
  );
  store.setPrompt(target, next.prompt);
  store.setReviewComments(target, next.reviewComments);
}

type PreparedCheckout = Awaited<
  ReturnType<ReturnType<typeof usePreparePullRequestThreadAction>["run"]>
>;

/**
 * Moves the draft opened for a checkout onto it once it is ready, keeping whatever the user
 * typed meanwhile. A send from that draft waits for this so it starts in the checkout.
 */
export function prepareDraftCheckout(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  checkout: Promise<PreparedCheckout>,
  isCancelled: () => boolean = () => false,
  signal?: AbortSignal,
) {
  return trackPendingDraftCheckout(
    draftId,
    projectRef,
    checkout,
    (prepared) => {
      if (prepared._tag === "Failure") return false;
      const { branch, worktreePath, pullRequest } = prepared.value;
      // A waiting send resumes right after this and must render the checkout first.
      flushSync(() =>
        useComposerDraftStore.getState().setDraftThreadContext(draftId, {
          branch,
          worktreePath,
          envMode: worktreePath === null ? "local" : "worktree",
          workspaceExplicit: true,
          environmentSelection: "manual",
          checkoutPullRequest: { url: pullRequest.url, branch },
        }),
      );
      return true;
    },
    isCancelled,
    signal,
  );
}

export type PullRequestHandoffDetail = Pick<
  PullRequestDetail,
  "projectId" | "workspaceRoot" | "url"
>;

export function usePullRequestHandoffs({
  environmentId,
  detail,
}: {
  environmentId: EnvironmentId;
  detail: PullRequestHandoffDetail | null;
}) {
  const m = useMessages();
  const t = useUiTranslation();
  const newThread = useNewThreadHandler();
  const prepareThread = usePreparePullRequestThreadAction({
    environmentId,
    cwd: detail?.workspaceRoot ?? null,
  });
  // Serialize all handoffs because they check out the same pull request.
  const [handoff, setHandoff] = useState<string | null>(null);
  // Prompt links hand over a URL alone, so the URL is what names the host.
  const terminology = (
    (detail && sourceControlClients.findByChangeRequestUrl(detail.url)) ||
    sourceControlClients.get(undefined)
  ).changeRequest;

  // Questions must not change checkouts or create worktrees.
  const openThreadWithTask = async (
    projectRef: ScopedProjectRef,
    task: PullRequestThreadTask | null,
    opened?: { draftId: DraftId },
  ): Promise<{ draftId: DraftId } | null> => {
    const session =
      opened ??
      (await newThread(projectRef).then(
        (result) => result,
        () => null,
      ));
    if (session === null) return null;
    if (task === null) return session;
    writeHandoffToComposer(session.draftId, task);
    return session;
  };

  const startAsk = async (kind: string, task: PullRequestThreadTask) => {
    if (!detail || handoff !== null) return;
    setHandoff(kind);
    const projectRef = scopeProjectRef(environmentId, detail.projectId);
    const opened = await openThreadWithTask(projectRef, task);
    setHandoff(null);
    if (opened === null) {
      toastManager.add({
        type: "error",
        title: t("Could not open a thread"),
        description: t("Try again from the project, or open a thread first."),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: t("Asked in a thread"),
      description:
        task.prompt.length > 0
          ? t("The question is in the composer. Read it over, then send.")
          : t("The {term} is in the composer. Type your question, then send.", {
              term: t(terminology.singular),
            }),
    });
  };

  const startHandoff = async (
    kind: string,
    task: PullRequestThreadTask | null,
    mode: "worktree" | "local" = "worktree",
  ) => {
    if (!detail || handoff !== null) return;
    setHandoff(kind);
    // Dismissing the loading toast cancels the handoff before it touches a draft.
    const cancel = new AbortController();
    // Explicit timeouts survive toast updates and would pin the result after loading.
    const toastId = toastManager.add({
      type: "loading",
      title: m(
        msg`Preparing the ${select(
          { term: changeRequestTermKind(terminology) },
          {
            mr: "merge request",
            cr: "change request",
            other: "pull request",
          },
        )} checkout...`,
      ),
      onClose: () => {
        cancel.abort();
      },
    });
    const projectRef = scopeProjectRef(environmentId, detail.projectId);
    // Checkout setup requires the thread to exist first.
    const opened = await newThread(projectRef, { envMode: mode, workspaceExplicit: true }).then(
      (session) => session,
      () => null,
    );
    if (cancel.signal.aborted) {
      setHandoff(null);
      return;
    }
    if (opened === null) {
      setHandoff(null);
      toastManager.update(toastId, {
        type: "error",
        title: t("Could not open a thread for the checkout"),
        description: t("Try again from the project, or open a thread first."),
      });
      return "failed";
    }
    const { value: prepared, applied } = await prepareDraftCheckout(
      opened.draftId,
      projectRef,
      prepareThread.run({
        reference: detail.url,
        mode,
        threadId: opened.threadId,
      }),
      () => cancel.signal.aborted,
      // A local checkout still moves the project's ref server-side, so a dismissed toast must
      // keep the draft's send waiting for it; only a worktree checkout can be abandoned.
      mode === "worktree" ? cancel.signal : undefined,
    );
    setHandoff(null);
    if (cancel.signal.aborted) return;
    if (prepared._tag === "Failure") {
      toastManager.update(toastId, {
        type: "error",
        title: t("Could not prepare the {term} checkout", { term: t(terminology.singular) }),
        description: checkoutFailureDescription(
          isAtomCommandInterrupted(prepared) ? undefined : squashAtomCommandFailure(prepared),
          m,
        ),
      });
      return "failed";
    }
    if (!applied) {
      toastManager.update(toastId, {
        type: "warning",
        title: t("Checked out, but the thread stayed where it was"),
        description: t(
          "The checkout is ready on `{branch}`. Point a thread at it from the branch picker, then ask again.",
          { branch: prepared.value.branch },
        ),
      });
      return;
    }
    if (task === null) {
      toastManager.update(
        toastId,
        prepared.value.isOnPullRequestHead
          ? {
              type: "success",
              title: mode === "local" ? t("Checked out here") : t("Checked out"),
              description:
                mode === "local"
                  ? t("This repository is on the {term}'s branch, with a thread open on it.", {
                      term: t(terminology.singular),
                    })
                  : t("The {term} is in its own worktree, with a thread open on it.", {
                      term: t(terminology.singular),
                    }),
            }
          : offHeadPullRequestCheckoutToast(terminology, m),
      );
      return;
    }
    await openThreadWithTask(projectRef, task, opened);
    toastManager.update(
      toastId,
      prepared.value.isOnPullRequestHead
        ? {
            type: "success",
            title: t("Checkout ready"),
            description: t("The task is in the composer. Read it over, then send."),
          }
        : offHeadPullRequestCheckoutToast(terminology, m),
    );
  };

  return { handoff, startAsk, startHandoff };
}
