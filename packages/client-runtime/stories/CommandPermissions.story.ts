import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  EnvironmentId,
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
    "enforces per-environment isolation, static/multi/dynamic scopes, and exact vs legacy grants",
    () => {
      const target = Commands.host("target", { label: "Target Host" });
      const other = Commands.host("other", { label: "Other Host" });
      const threadId = ThreadId.make("thread");
      const prepareInput = { cwd: "/repo", reference: "123", mode: "worktree", threadId };
      const staticCases = [
        { method: WS_METHODS.serverRefreshProviders, scope: AuthOrchestrationReadScope },
        { method: WS_METHODS.serverReclaimDatabaseSpace, scope: AuthEnvironmentMaintainScope },
        { method: WS_METHODS.providerMcpSignInStart, scope: AuthProvidersManageScope },
        { method: WS_METHODS.workflowsSaveDefinition, scope: AuthTerminalOperateScope },
        { method: WS_METHODS.peerLinksAnswerRequest, scope: AuthAccessWriteScope },
      ] as const;
      const secretScopes = [AuthSettingsWriteScope, AuthProvidersManageScope] as const;
      const stackedActions = [
        "commit",
        "push",
        "commit_push",
        "create_pr",
        "commit_push_pr",
      ] as const;

      return Story.make({
        name: "permissions-scope-enforcement-matrix",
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

        // Dynamic input scopes: vcsInit, gitPreparePullRequestThread, gitRunStackedAction.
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

        // Exact empty permissions vs legacy omitted permissions fallback.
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

        Commands.setHostGrantedScopes(target, [AuthOrchestrationOperateScope]),
        Commands.setSession(target, null),
        Commands.expectAllowed(target, WS_METHODS.vcsInit),
      );
    },
  );

  it.effect(
    "handles session lifecycle states, peer-link command guarding, and unguarded RPC rejection",
    () => {
      const target = Commands.host("target", { label: "Target Host" });
      const other = Commands.host("other", { label: "Other Host" });
      const linkInput = {
        url: PEER_SUMMARY.urls[0]!,
        pairingCode: "test-code",
        access: PEER_SUMMARY.access,
      };

      return Story.make({
        name: "permissions-lifecycle-peer-links-and-unguarded-rpc",
        hosts: [target, other],
      })(
        Commands.servePeerLinks(target, PEER_SUMMARY),
        Commands.recordUnguardedWrites(target),
        Commands.connect(target),
        Commands.connect(other),

        // 1. Gated initial /api/auth/session suspends authorize until grant arrives.
        Commands.gateSession(target, [AuthOrchestrationOperateScope]),
        Commands.startAuthorize(target, WS_METHODS.scheduledTasksDelete),
        Commands.awaitSessionGateStarted(target),
        Commands.expectAuthorizePending(target),
        Commands.releaseSessionGate(target),
        Commands.expectAuthorizeResolved(target, WS_METHODS.scheduledTasksDelete),

        // 2. HTTP 500 -> denied, authenticated:false -> denied, waiting(success) -> accepted.
        Commands.resetClient(),
        Commands.failSessionHttp(target, 500),
        Commands.mountSession(target, { expectTag: "Failure" }),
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

        Commands.gateSession(target, [AuthOrchestrationOperateScope]),
        Commands.refreshSession(target),
        Commands.awaitSessionGateStarted(target),
        Commands.expectSessionState(target, { tag: "Success", waiting: true }),
        Commands.expectAllowed(target, WS_METHODS.scheduledTasksDelete),
        Commands.releaseSessionGate(target, { awaitSettled: true }),

        // 3. End-to-end peerLinks guarding across target (read-only) and other (write).
        Commands.grant(other, [AuthAccessWriteScope]),
        Commands.grant(target, [AuthAccessReadScope]),
        Commands.mountPeerLinksList(target, { expectLinks: [] }),

        Commands.expectPeerLinkDenied(target, linkInput, {
          requiredPermission: AuthAccessWriteScope,
        }),

        Commands.grant(target, [AuthAccessReadScope, AuthAccessWriteScope]),
        Commands.linkPeer(target, linkInput, { expectLinks: [PEER_SUMMARY] }),

        Commands.grant(target, [AuthAccessReadScope]),
        Commands.expectPeerUnlinkDenied(target, PEER_SUMMARY.environmentId, {
          requiredPermission: AuthAccessWriteScope,
          expectLinks: [PEER_SUMMARY],
        }),

        Commands.grant(target, [AuthAccessReadScope, AuthAccessWriteScope]),
        Commands.unlinkPeer(target, PEER_SUMMARY.environmentId, { expectLinks: [] }),

        // 4. Direct requestGuarded / runStreamGuarded outside RpcPermissionGuard fail before socket.
        Commands.expectUnguardedUnaryRejected(target, WS_METHODS.scheduledTasksDelete, {
          id: ScheduledTaskId.make("task"),
        }),
        Commands.expectUnguardedStreamRejected(target, WS_METHODS.gitRunStackedAction, {
          actionId: "test-action",
          cwd: "/repo",
          action: "commit",
        }),
        Commands.expectNoUnguardedWrites(target, [
          WS_METHODS.scheduledTasksDelete,
          WS_METHODS.gitRunStackedAction,
        ]),
      );
    },
  );
});
