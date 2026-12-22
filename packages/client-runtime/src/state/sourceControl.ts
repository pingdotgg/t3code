import {
  RequirementIssueError,
  RequirementIssueListResult,
  SourceControlProviderKind,
  SourceControlSignInError,
  issueSourceKey,
  WS_METHODS,
  type EnvironmentId,
  type MaintainableTool,
  type MeituanCodeSignInIssue,
  type ServerSettings,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { UiTranslator } from "@t3tools/shared/uiLocale";
import { issueSourceProjectIdBatches } from "../issueSources.ts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import { invalidateCachedVcsRefs } from "./vcsRefInvalidation.ts";
import { persistQuery } from "./queryPersistence.ts";
import { request, subscribeMeituanTools, subscribeSourceControlTools } from "../rpc/client.ts";

const unconfiguredSourceMessage = new RequirementIssueError({
  operation: "resolve",
  reason: "invalid-target",
}).message;

type MeituanSignInState =
  | "idle"
  | "starting"
  | "waiting"
  | "cancelling"
  | "failed"
  | "cancel-failed"
  | "refreshing"
  | "refresh-failed";

const meituanSignInInput = {
  provider: SourceControlProviderKind.make("meituan"),
  host: "git.sankuai.com",
};
const isSignInError = Schema.is(SourceControlSignInError);

export function meituanSignInNotice(
  issue: MeituanCodeSignInIssue,
  state: MeituanSignInState,
  canSignIn: boolean,
  connected: boolean,
) {
  return {
    title:
      issue === "expired"
        ? msg("Meituan Code sign-in has expired")
        : msg("Meituan Code sign-in could not be verified"),
    detail: !connected
      ? msg("Reconnect to this environment to sign in.")
      : !canSignIn
        ? msg("Ask this environment's administrator to sign in to Meituan Code.")
        : state === "waiting" || state === "cancelling"
          ? msg("Confirm sign-in in MOA.")
          : state === "failed"
            ? msg("Could not sign in to Meituan Code. Try again.")
            : state === "cancel-failed"
              ? msg("Could not cancel sign-in. Try again.")
              : state === "refresh-failed"
                ? msg("Could not refresh pull requests. Try again.")
                : null,
    action:
      !connected || !canSignIn
        ? null
        : state === "waiting" || state === "cancelling" || state === "cancel-failed"
          ? {
              kind: "cancel" as const,
              label: msg("Cancel sign-in"),
              disabled: state === "cancelling",
            }
          : state === "refreshing" || state === "refresh-failed"
            ? {
                kind: "refresh" as const,
                label:
                  state === "refreshing" ? msg("Refreshing pull requests…") : msg("Retry refresh"),
                disabled: state === "refreshing",
              }
            : {
                kind: "signIn" as const,
                label: state === "starting" ? msg("Starting sign-in…") : msg("Sign in again"),
                disabled: state === "starting",
              },
  };
}

const retainFailedIssueGroups = Effect.fn("sourceControl.retainFailedIssueGroups")(function* (
  result: typeof RequirementIssueListResult.Type,
  previous: Option.Option<typeof RequirementIssueListResult.Type>,
) {
  if (Option.isNone(previous) || result.failures.length === 0) return result;
  const failedProjects = new Set(
    result.failures
      .filter((failure) => failure.reason !== unconfiguredSourceMessage)
      .map((failure) => failure.projectId),
  );
  const freshSources = new Set(result.groups.map((group) => issueSourceKey(group.source)));
  const candidates = previous.value.groups.filter(
    (group) =>
      !freshSources.has(issueSourceKey(group.source)) &&
      group.projectIds.some((id) => failedProjects.has(id)),
  );
  if (!candidates.length) return result;
  const projectIds = [...new Set(candidates.flatMap((group) => group.projectIds))];
  const sources = yield* Effect.forEach(
    Array.chunksOf(projectIds, 500),
    (projectIds) => request(WS_METHODS.issuesSources, { projectIds }),
    { concurrency: 2 },
  ).pipe(
    Effect.map(Array.flatten),
    Effect.orElseSucceed(() => null),
  );
  const byProject = new Map(sources?.map((project) => [project.projectId, project]));
  const saved = candidates.flatMap((group) => {
    const projectIds = group.projectIds.filter((id) => {
      if (sources === null) return true;
      const project = byProject.get(id);
      return (
        project !== undefined &&
        (project.sources.some(
          (source) => issueSourceKey(source) === issueSourceKey(group.source),
        ) ||
          (project.error !== undefined && project.error !== unconfiguredSourceMessage))
      );
    });
    return projectIds.length ? [{ ...group, projectIds }] : [];
  });
  return saved.length ? { ...result, groups: [...result.groups, ...saved] } : result;
});

export function sourceControlToolStatus(tool: MaintainableTool, t: UiTranslator): string {
  switch (tool.phase) {
    case "running":
      return tool.version ? t("Updating tool...") : t("Installing tool...");
    case "verifying":
      return t("Verifying active executable...");
    case "succeeded":
      return t("Installation verified.");
    case "unchanged":
      return t(tool.message ?? "The version is unchanged.");
    case "failed":
      return t(tool.message ?? "Installation failed.");
    case "idle":
      return tool.status === "unknown"
        ? t("Inspection failed.")
        : tool.status === "missing"
          ? t("Not installed")
          : tool.version === null
            ? t("Unknown")
            : tool.reason
              ? t("Manual maintenance")
              : t("Installed");
  }
}

export function createSourceControlEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
  settingsValueAtom?: (id: EnvironmentId) => Atom.Atom<ServerSettings | null>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const issueRefresh = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
  const sourcesRefresh = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
  const sourceConfiguration = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const settings = settingsValueAtom ? get(settingsValueAtom(id)) : null;
      return JSON.stringify([
        settings?.issueProjectSources,
        settings?.meituanIntegrationEnabled,
        settings?.meituanRequirementsEnabled,
      ]);
    }),
  );
  const withSourceConfiguration = (refresh: typeof issueRefresh) =>
    Atom.family((id: EnvironmentId) => {
      // Both parts are primitives, so reuse the tuple while they stay equal. A rebuilt trigger
      // then keeps its identity instead of looking like a change and refetching fresh queries.
      let last: readonly [string, number] | undefined;
      return Atom.make((get) => {
        const source = get(sourceConfiguration(id));
        const revision = get(refresh(id));
        if (last !== undefined && last[0] === source && last[1] === revision) return last;
        last = [source, revision];
        return last;
      });
    });
  const sourceChanges = withSourceConfiguration(sourcesRefresh);
  const issueChanges = withSourceConfiguration(issueRefresh);
  const issueSources = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:issues:sources",
    tag: WS_METHODS.issuesSources,
    refreshTrigger: ({ environmentId }) => sourceChanges(environmentId),
    execute: (input) =>
      Effect.forEach(
        issueSourceProjectIdBatches(input.projectIds),
        (projectIds) => request(WS_METHODS.issuesSources, { ...input, projectIds }),
        { concurrency: 2 },
      ).pipe(Effect.map(Array.flatten)),
  });
  // A pending server authorization must not hold up other source control commands.
  const startSignIn = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:source-control:sign-in-start",
    tag: WS_METHODS.sourceControlSignInStart,
  });
  const waitForSignIn = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:source-control:sign-in-wait",
    tag: WS_METHODS.sourceControlSignInWait,
  });
  const cancelSignIn = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:source-control:sign-in-cancel",
    tag: WS_METHODS.sourceControlSignInCancel,
  });
  const invalidateAfterSignIn = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:source-control:invalidate-after-sign-in",
    tag: WS_METHODS.pullRequestsInvalidate,
  });
  const meituanSignInState = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<MeituanSignInState>("idle").pipe(Atom.setIdleTTL(5 * 60_000)),
  );
  const retryMeituanList = async (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    reload: () => Promise<boolean> | boolean,
  ) => {
    const state = meituanSignInState(environmentId);
    registry.set(state, "refreshing");
    const invalidation = await runAtomCommand(
      registry,
      invalidateAfterSignIn,
      { environmentId, input: { notifyReaders: false } },
      { reportFailure: false },
    );
    const refreshed = invalidation._tag === "Success" && (await reload());
    registry.set(state, refreshed ? "idle" : "refresh-failed");
  };
  const reconnectMeituanCode = async (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    reload: () => Promise<boolean> | boolean,
  ) => {
    const state = meituanSignInState(environmentId);
    const current = registry.get(state);
    if (current !== "idle" && current !== "failed") return;
    registry.set(state, "starting");
    const target = { environmentId, input: meituanSignInInput };
    const options = { reportFailure: false };
    const started = await runAtomCommand(registry, startSignIn, target, options);
    if (started._tag !== "Success") {
      registry.set(state, "failed");
      return;
    }
    registry.set(state, "waiting");
    const result = await runAtomCommand(registry, waitForSignIn, target, options);
    if (result._tag === "Success") {
      await retryMeituanList(registry, environmentId, reload);
    } else {
      const error = squashAtomCommandFailure(result);
      registry.set(state, isSignInError(error) && error.reason === "cancelled" ? "idle" : "failed");
    }
  };
  const cancelMeituanCodeSignIn = async (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => {
    const state = meituanSignInState(environmentId);
    const current = registry.get(state);
    if (current !== "waiting" && current !== "cancel-failed") return;
    registry.set(state, "cancelling");
    const result = await runAtomCommand(
      registry,
      cancelSignIn,
      { environmentId, input: meituanSignInInput },
      { reportFailure: false },
    );
    if (result._tag !== "Success" && registry.get(state) === "cancelling") {
      registry.set(state, "cancel-failed");
    }
  };
  const clearMeituanRefreshFailure = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => {
    const state = meituanSignInState(environmentId);
    if (registry.get(state) === "refresh-failed") {
      registry.set(state, "idle");
    }
  };
  return {
    meituanSignInState,
    clearMeituanRefreshFailure,
    reconnectMeituanCode,
    retryMeituanList,
    cancelMeituanCodeSignIn,
    sourceChanges,
    issueSources,
    tools: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:source-control:tools",
      subscribe: subscribeSourceControlTools,
    }),
    meituanTools: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:meituan:tools",
      subscribe: subscribeMeituanTools,
    }),
    refreshTools: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:tools-refresh",
      tag: WS_METHODS.sourceControlToolsRefresh,
    }),
    startTool: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:tool-start",
      tag: WS_METHODS.sourceControlToolStart,
    }),
    refreshIssueSources: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:refresh-sources",
      tag: WS_METHODS.issuesSources,
      execute: (input) =>
        Effect.forEach(
          issueSourceProjectIdBatches(input.projectIds),
          (projectIds) => request(WS_METHODS.issuesSources, { ...input, projectIds }),
          { concurrency: 2 },
        ).pipe(Effect.map(Array.flatten)),
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.update(issueRefresh(environmentId), (value) => value + 1);
          registry.update(sourcesRefresh(environmentId), (value) => value + 1);
        }),
    }),
    issues: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:list",
      tag: WS_METHODS.requirementIssuesList,
      persistence: persistQuery(RequirementIssueListResult),
      execute: (input, _emit, previous) =>
        request(WS_METHODS.requirementIssuesList, input).pipe(
          Effect.flatMap((result) => retainFailedIssueGroups(result, previous)),
        ),
      refreshTrigger: ({ environmentId }) => issueChanges(environmentId),
    }),
    issueBranches: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:branches",
      tag: WS_METHODS.issueBranches,
      refreshTrigger: ({ environmentId }) => issueChanges(environmentId),
    }),
    issueDetail: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:detail",
      tag: WS_METHODS.issuesRead,
      refreshTrigger: ({ environmentId }) => issueChanges(environmentId),
    }),
    issuePeople: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:people",
      tag: WS_METHODS.issuesPeople,
    }),
    issueMetadata: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issues:metadata",
      tag: WS_METHODS.issuesMetadata,
    }),
    createIssue: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:create",
      tag: WS_METHODS.requirementIssuesCreate,
      scheduler: commandScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.update(issueRefresh(environmentId), (value) => value + 1)),
    }),
    setIssueState: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issues:set-state",
      tag: WS_METHODS.requirementIssuesSetState,
      scheduler: commandScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.update(issueRefresh(environmentId), (value) => value + 1)),
    }),
    branchIssues: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:branch-issues",
      tag: WS_METHODS.branchIssuesList,
      refreshTrigger: ({ environmentId }) => issueChanges(environmentId),
    }),
    branchIssueDetail: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:branch-issue-detail",
      tag: WS_METHODS.branchIssuesRead,
    }),
    updateBranchIssues: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:update-branch-issues",
      tag: WS_METHODS.branchIssuesUpdate,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.update(issueRefresh(environmentId), (value) => value + 1)),
    }),
    exportProjectConfigurations: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:export-configuration",
      tag: WS_METHODS.projectsExportConfiguration,
    }),
    importProjectConfigurations: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:import-configuration",
      tag: WS_METHODS.projectsImportConfiguration,
    }),
    retryProjectImport: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:retry-import",
      tag: WS_METHODS.projectsRetryImport,
    }),
    forgetProjectImport: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:forget-import",
      tag: WS_METHODS.projectsForgetImport,
    }),
    projectImports: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:projects:imports",
      tag: WS_METHODS.subscribeProjectImports,
    }),
    discovery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:source-control-discovery",
      tag: WS_METHODS.serverDiscoverSourceControl,
    }),
    repositoryReviewers: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:repository-reviewers",
      tag: WS_METHODS.sourceControlRepositoryReviewersList,
      staleTimeMs: 30_000,
    }),
    syncRepositoryReviewers: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:sync-repository-reviewers",
      tag: WS_METHODS.sourceControlRepositoryReviewersSync,
      scheduler: commandScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    updateRepositoryReviewers: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:update-repository-reviewers",
      tag: WS_METHODS.sourceControlRepositoryReviewersUpdate,
      scheduler: commandScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    deleteRepositoryReviewers: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:delete-repository-reviewers",
      tag: WS_METHODS.sourceControlRepositoryReviewersDelete,
      scheduler: commandScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    appAccess: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:app-access",
      tag: WS_METHODS.sourceControlAppAccess,
    }),
    // One check, as after cloning, where no view keeps the query mounted.
    checkAppAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:check-app-access",
      tag: WS_METHODS.sourceControlAppAccess,
    }),
    checkStarred: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:check-starred",
      tag: WS_METHODS.sourceControlStarred,
    }),
    star: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:star",
      tag: WS_METHODS.sourceControlStar,
    }),
    repository: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:repository",
      tag: WS_METHODS.sourceControlLookupRepository,
    }),
    // Creation resolves its host when it runs, so a reopened dialog must not show an older one.
    publishHost: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:source-control:publish-host",
      tag: WS_METHODS.sourceControlPublishHost,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    // Clone-backed project creation. The RPC returns once the project exists
    // and the clone runs in the background; `projectClones` carries progress.
    startProjectClone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:project-clone-start",
      tag: WS_METHODS.projectCloneStart,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => environmentId,
      },
    }),
    // Cancel and retry share the start queue so a double click cannot race
    // two actions against the same clone.
    cancelProjectClone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:project-clone-cancel",
      tag: WS_METHODS.projectCloneCancel,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => environmentId,
      },
    }),
    retryProjectClone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:project-clone-retry",
      tag: WS_METHODS.projectCloneRetry,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => environmentId,
      },
    }),
    startSignIn,
    waitForSignIn,
    cancelSignIn,
    projectClones: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:source-control:project-clones",
      tag: WS_METHODS.subscribeProjectClones,
    }),
    publishRepository: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:source-control:publish-repository",
      tag: WS_METHODS.sourceControlPublishRepository,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: (target, registry) =>
        invalidateCachedVcsRefs(registry, {
          environmentId: target.environmentId,
          cwd: target.input.cwd,
        }),
    }),
  };
}
