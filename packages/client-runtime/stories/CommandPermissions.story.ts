import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ScheduledTaskId,
  ThreadId,
  WS_METHODS,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import * as Story from "../testkit/story/Story.ts";

const { Commands } = Story;

const PEER_SUMMARY: PeerLinkSummary = {
  environmentId: EnvironmentId.make("peer"),
  label: "Box",
  urls: ["https://box.example.test"],
  access: "auto",
  linkedAt: DateTime.makeUnsafe("2026-10-01T12:00:00Z"),
  expiresAt: DateTime.makeUnsafe("2026-10-31T12:00:00Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
};

describe("Spec: Command Permissions and Scope Enforcement", () => {
  it.effect(
    "enforces per-environment isolation, memoization, and static single- and multi-scope grants",
    () => {
      const target = Commands.host("target", { label: "Target Host" });
      const other = Commands.host("other", { label: "Other Host" });
      const staticCases = [
        { method: WS_METHODS.serverRefreshProviders, scope: AuthOrchestrationReadScope },
        { method: WS_METHODS.serverReclaimDatabaseSpace, scope: AuthEnvironmentMaintainScope },
        { method: WS_METHODS.providerMcpSignInStart, scope: AuthProvidersManageScope },
        { method: WS_METHODS.workflowsSaveDefinition, scope: AuthTerminalOperateScope },
        { method: WS_METHODS.peerLinksAnswerRequest, scope: AuthAccessWriteScope },
      ] as const;
      const secretScopes = [AuthSettingsWriteScope, AuthProvidersManageScope] as const;

      return Story.make({
        name: "permissions-static-and-multi-scope",
        hosts: [target, other],
      })(
        Commands.connect(target),
        Commands.connect(other),
        Commands.grant(target, [AuthOrchestrationOperateScope]),
        Commands.grant(other, []),

        // Per-environment isolation and referential memoization of permissionAtom.
        Commands.expectAllowed(target, WS_METHODS.scheduledTasksDelete, { memoized: true }),
        Commands.expectDenied(other, WS_METHODS.scheduledTasksDelete),

        // Representative static single-scope commands.
        ...staticCases.flatMap(({ method, scope }) => [
          Commands.grant(target, [AuthOrchestrationOperateScope]),
          Commands.expectDenied(target, method, { requiredPermission: scope }),
          Commands.grant(target, [scope]),
          Commands.expectAllowed(target, method),
          Commands.expectDenied(other, method),
          Commands.grant(target, []),
          Commands.expectDenied(target, method),
        ]),

        // Multi-scope command requires every listed grant.
        Commands.grant(target, [AuthOrchestrationOperateScope]),
        Commands.expectDenied(target, WS_METHODS.serverCheckSecretSource),
        ...secretScopes.flatMap((missing) => [
          Commands.grant(
            target,
            secretScopes.filter((scope) => scope !== missing),
          ),
          Commands.expectDenied(target, WS_METHODS.serverCheckSecretSource),
        ]),
        Commands.grant(target, secretScopes),
        Commands.expectAllowed(target, WS_METHODS.serverCheckSecretSource),
      );
    },
  );

  it.effect(
    "evaluates dynamic input scopes and distinguishes exact empty permissions from legacy fallbacks",
    () => {
      const target = Commands.host("target", { label: "Target Host" });
      const threadId = ThreadId.make("thread");
      const prepareInput = { cwd: "/repo", reference: "123", mode: "worktree", threadId };
      const stackedActions = [
        "commit",
        "push",
        "commit_push",
        "create_pr",
        "commit_push_pr",
      ] as const;

      return Story.make({ name: "permissions-dynamic-and-legacy-grants", hosts: [target] })(
        Commands.connect(target),

        Commands.grant(target, [AuthOrchestrationOperateScope]),
        Commands.expectDenied(target, WS_METHODS.vcsInit, {
          requiredPermission: AuthSourceControlWriteScope,
        }),

        Commands.grant(target, [AuthSourceControlWriteScope]),
        Commands.expectAllowed(target, WS_METHODS.vcsInit),
        Commands.expectDenied(target, WS_METHODS.gitPreparePullRequestThread, {
          input: prepareInput,
          requiredScope: AuthOrchestrationOperateScope,
        }),
        Commands.expectAllowed(target, WS_METHODS.gitPreparePullRequestThread, {
          input: { ...prepareInput, threadId: undefined },
        }),
        ...stackedActions.flatMap((action) => {
          const input = { actionId: "action", cwd: "/repo", action };
          const withThread = { ...input, threadId };
          const readsThread = action === "create_pr" || action === "commit_push_pr";
          return [
            Commands.expectAllowed(target, WS_METHODS.gitRunStackedAction, { input }),
            readsThread
              ? Commands.expectDenied(target, WS_METHODS.gitRunStackedAction, {
                  input: withThread,
                  requiredPermission: AuthOrchestrationReadScope,
                })
              : Commands.expectAllowed(target, WS_METHODS.gitRunStackedAction, {
                  input: withThread,
                }),
          ];
        }),

        Commands.grant(target, [AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
        Commands.expectAllowed(target, WS_METHODS.gitPreparePullRequestThread, {
          input: prepareInput,
        }),

        Commands.grant(target, [AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
        ...stackedActions.map((action) =>
          Commands.expectAllowed(target, WS_METHODS.gitRunStackedAction, {
            input: { actionId: "action", cwd: "/repo", action, threadId },
          }),
        ),

        // Exact empty permissions deny; legacy omitted permissions and default host scopes fall back.
        Commands.setSession(target, {
          authenticated: true,
          scopes: [AuthOrchestrationOperateScope],
          permissions: [],
        }),
        Commands.expectDenied(target, WS_METHODS.vcsInit, {
          requiredPermission: AuthSourceControlWriteScope,
          requiredScope: AuthOrchestrationOperateScope,
        }),

        Commands.setSession(target, {
          authenticated: true,
          scopes: [AuthOrchestrationOperateScope],
        }),
        Commands.expectAllowed(target, WS_METHODS.vcsInit),

        Commands.setSession(target, null, { defaultScopes: [AuthOrchestrationOperateScope] }),
        Commands.expectAllowed(target, WS_METHODS.vcsInit),
      );
    },
  );

  it.effect("suspends authorize while initial /api/auth/session is still in flight", () => {
    const target = Commands.host("target", { label: "Target Host" });

    return Story.make({ name: "permissions-gated-initial-session", hosts: [target] })(
      Commands.connect(target),
      Commands.gateSession(target, [AuthOrchestrationOperateScope]),
      Commands.authorize(target, WS_METHODS.scheduledTasksDelete, "start"),
      Commands.releaseSessionGate(target),
      Commands.authorize(target, WS_METHODS.scheduledTasksDelete, "await"),
    );
  });

  it.effect(
    "denies on session HTTP failure or unauthenticated state and preserves grants while refreshing",
    () => {
      const target = Commands.host("target", { label: "Target Host" });

      return Story.make({ name: "permissions-session-lifecycle-states", hosts: [target] })(
        Commands.connect(target),

        Commands.setSession(target, { httpStatus: 500 }, { expectTag: "Failure" }),
        Commands.expectDenied(target, WS_METHODS.scheduledTasksDelete),

        Commands.setSession(
          target,
          {
            authenticated: false,
            scopes: [AuthOrchestrationOperateScope],
            permissions: [AuthOrchestrationOperateScope],
          },
          { expectTag: "Success" },
        ),
        Commands.expectDenied(target, WS_METHODS.scheduledTasksDelete),

        Commands.grant(target, [AuthOrchestrationOperateScope], { expectTag: "Success" }),
        Commands.expectAllowed(target, WS_METHODS.scheduledTasksDelete),

        Commands.gateSession(target, [AuthOrchestrationOperateScope], { refresh: true }),
        Commands.expectAllowed(target, WS_METHODS.scheduledTasksDelete),
        Commands.releaseSessionGate(target, { awaitSettled: true }),
      );
    },
  );

  it.effect("guards peerLinks link and unlink commands per environment", () => {
    const target = Commands.host("target", { label: "Target Host" });
    const other = Commands.host("other", { label: "Other Host" });
    const linkInput = {
      url: PEER_SUMMARY.urls[0]!,
      pairingCode: "test-code",
      access: PEER_SUMMARY.access,
    };

    return Story.make({ name: "permissions-peer-links-guarding", hosts: [target, other] })(
      Commands.servePeerLinks(target, PEER_SUMMARY),
      Commands.connect(target),
      Commands.connect(other),
      Commands.grant(other, [AuthAccessWriteScope]),
      Commands.grant(target, [AuthAccessReadScope]),
      Commands.expectPeerLinks(target, []),

      Commands.peerLink(
        target,
        { action: "link", input: linkInput },
        { denied: AuthAccessWriteScope },
      ),

      Commands.grant(target, [AuthAccessReadScope, AuthAccessWriteScope]),
      Commands.peerLink(
        target,
        { action: "link", input: linkInput },
        { expectLinks: [PEER_SUMMARY] },
      ),

      Commands.grant(target, [AuthAccessReadScope]),
      Commands.peerLink(
        target,
        { action: "unlink", environmentId: PEER_SUMMARY.environmentId },
        { denied: AuthAccessWriteScope, expectLinks: [PEER_SUMMARY] },
      ),

      Commands.grant(target, [AuthAccessReadScope, AuthAccessWriteScope]),
      Commands.peerLink(
        target,
        { action: "unlink", environmentId: PEER_SUMMARY.environmentId },
        { expectLinks: [] },
      ),
    );
  });

  it.effect(
    "rejects direct requestGuarded and runStreamGuarded calls outside RpcPermissionGuard before socket",
    () => {
      const target = Commands.host("target", { label: "Target Host" });

      return Story.make({ name: "permissions-unguarded-rpc-rejection", hosts: [target] })(
        Commands.connect(target),
        Commands.expectUnguardedRejected(target, "unary", WS_METHODS.scheduledTasksDelete, {
          id: ScheduledTaskId.make("task"),
        }),
        Commands.expectUnguardedRejected(target, "stream", WS_METHODS.gitRunStackedAction, {
          actionId: "test-action",
          cwd: "/repo",
          action: "commit",
        }),
      );
    },
  );

  it.effect(
    "enforces destination grants for fork workflows, work items, worktrees, handoff, imports, skills, and issues",
    () => {
      const target = Commands.host("target", { label: "Target Host" });
      const other = Commands.host("other", { label: "Other Host" });
      const orchestrationTargetMethods = [
        WS_METHODS.workItemsMutate,
        WS_METHODS.workItemsGenerateDraft,
        WS_METHODS.threadPredictMessage,
        ORCHESTRATION_V2_WS_METHODS.stopWorkflow,
        WS_METHODS.workflowsAnswer,
        WS_METHODS.workflowsResume,
        WS_METHODS.workflowsCancel,
        WS_METHODS.workspaceRecovery,
        WS_METHODS.workspaceCheckout,
        WS_METHODS.threadHandoffStart,
        WS_METHODS.threadHandoffCancel,
        WS_METHODS.threadHandoffAdopt,
      ] as const;
      const singleScopeCases = [
        {
          method: WS_METHODS.daxiangApprovalMutate,
          scope: AuthSettingsWriteScope,
          input: { type: "restart" as const },
        },
        { method: WS_METHODS.previewClose, scope: AuthPreviewOperateScope, input: undefined },
        {
          method: WS_METHODS.providerAuthRemoveMethod,
          scope: AuthProvidersManageScope,
          input: undefined,
        },
        {
          method: WS_METHODS.sourceControlToolStart,
          scope: AuthEnvironmentMaintainScope,
          input: undefined,
        },
        {
          method: WS_METHODS.workspaceAddTaskFolderRepository,
          scope: AuthSourceControlWriteScope,
          input: undefined,
        },
        { method: WS_METHODS.skillsMutate, scope: AuthProvidersManageScope, input: undefined },
        { method: WS_METHODS.skillsInspect, scope: AuthProvidersManageScope, input: undefined },
        { method: WS_METHODS.skillsExport, scope: AuthProvidersManageScope, input: undefined },
        { method: WS_METHODS.skillsPreviewCopy, scope: AuthProvidersManageScope, input: undefined },
        { method: WS_METHODS.skillsCopy, scope: AuthProvidersManageScope, input: undefined },
        { method: WS_METHODS.issuesCreate, scope: AuthSourceControlWriteScope, input: undefined },
        { method: WS_METHODS.issuesSetState, scope: AuthSourceControlWriteScope, input: undefined },
        {
          method: WS_METHODS.requirementIssuesCreate,
          scope: AuthSourceControlWriteScope,
          input: undefined,
        },
        {
          method: WS_METHODS.requirementIssuesSetState,
          scope: AuthSourceControlWriteScope,
          input: undefined,
        },
      ] as const;
      const multiScopeCases = [
        {
          method: WS_METHODS.projectsImportConfiguration,
          scopes: [
            AuthSourceControlWriteScope,
            AuthOrchestrationOperateScope,
            AuthSettingsWriteScope,
          ],
          input: undefined,
        },
        {
          method: WS_METHODS.projectsRetryImport,
          scopes: [
            AuthSourceControlWriteScope,
            AuthOrchestrationOperateScope,
            AuthSettingsWriteScope,
          ],
          input: undefined,
        },
        {
          method: WS_METHODS.projectsImportFolders,
          scopes: [AuthOrchestrationOperateScope, AuthFilesystemReadScope],
          input: undefined,
        },
        {
          method: WS_METHODS.providerEndpointValidate,
          scopes: [AuthProvidersManageScope, AuthOrchestrationOperateScope],
          input: { check: "model" as const },
        },
      ] as const;
      const legacySourceControlMethods = [
        WS_METHODS.branchIssuesUpdate,
        WS_METHODS.pullRequestsSendReviewLink,
      ] as const;

      return Story.make({
        name: "permissions-fork-guarded-methods",
        hosts: [target, other],
      })(
        Commands.connect(target),
        Commands.connect(other),
        Commands.grant(other, []),

        // Target orchestration-operate commands (plus workItemsMutate confirm_scope dynamic scope).
        Commands.grant(target, [AuthOrchestrationReadScope]),
        ...orchestrationTargetMethods.map((method) =>
          Commands.expectDenied(target, method, {
            requiredPermission: AuthOrchestrationOperateScope,
          }),
        ),
        Commands.grant(target, [AuthOrchestrationOperateScope]),
        ...orchestrationTargetMethods.flatMap((method) => [
          Commands.expectAllowed(target, method, { memoized: true }),
          Commands.expectDenied(other, method),
        ]),
        Commands.expectDenied(target, WS_METHODS.workItemsMutate, {
          input: { type: "confirm_scope" },
          requiredPermission: AuthSourceControlWriteScope,
        }),
        Commands.grant(target, [AuthOrchestrationOperateScope, AuthSourceControlWriteScope]),
        Commands.expectAllowed(target, WS_METHODS.workItemsMutate, {
          input: { type: "confirm_scope" },
        }),

        // Managed worktrees: remove/removeResiduals need source-control; restore needs both.
        Commands.grant(target, [AuthSourceControlWriteScope]),
        Commands.expectAllowed(target, WS_METHODS.managedWorktreesRemove),
        Commands.expectAllowed(target, WS_METHODS.managedWorktreesRemoveResiduals),
        Commands.expectDenied(other, WS_METHODS.managedWorktreesRemove),
        Commands.expectDenied(other, WS_METHODS.managedWorktreesRemoveResiduals),
        Commands.expectDenied(target, WS_METHODS.managedWorktreesRestore, {
          requiredScope: AuthOrchestrationOperateScope,
        }),
        Commands.grant(target, [AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
        Commands.expectAllowed(target, WS_METHODS.managedWorktreesRestore),

        // Single-scope fork commands.
        ...singleScopeCases.flatMap(({ method, scope, input }) => [
          Commands.grant(target, [AuthOrchestrationOperateScope]),
          Commands.expectDenied(target, method, { input, requiredPermission: scope }),
          Commands.grant(target, [scope]),
          Commands.expectAllowed(target, method, { input }),
          Commands.expectDenied(other, method, { input }),
        ]),

        // Multi-scope fork commands + providerEndpointValidate connection vs model check.
        ...multiScopeCases.flatMap(({ method, scopes, input }) => [
          ...scopes.flatMap((missing) => [
            Commands.grant(
              target,
              scopes.filter((scope) => scope !== missing),
            ),
            Commands.expectDenied(target, method, { input, requiredPermission: missing }),
          ]),
          Commands.grant(target, scopes),
          Commands.expectAllowed(target, method, { input }),
          Commands.expectDenied(other, method, { input }),
        ]),
        Commands.grant(target, [AuthProvidersManageScope]),
        Commands.expectAllowed(target, WS_METHODS.providerEndpointValidate, {
          input: { check: "connection" },
        }),
        Commands.expectDenied(target, WS_METHODS.providerEndpointValidate, {
          input: { check: "model" },
          requiredPermission: AuthOrchestrationOperateScope,
        }),

        // Exact empty permissions deny while legacy parent grant falls back for fork source-control commands.
        Commands.setSession(target, {
          authenticated: true,
          scopes: [AuthOrchestrationOperateScope],
          permissions: [],
        }),
        ...legacySourceControlMethods.map((method) =>
          Commands.expectDenied(target, method, {
            requiredPermission: AuthSourceControlWriteScope,
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
        Commands.setSession(target, {
          authenticated: true,
          scopes: [AuthOrchestrationOperateScope],
        }),
        ...legacySourceControlMethods.map((method) => Commands.expectAllowed(target, method)),
      );
    },
  );
});
