import {
  IssueTrackerKind,
  ProjectId,
  PullRequestOperationError,
  type PullRequestRef,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { SshConnectionProfile } from "../src/connection/catalog.ts";
import * as Story from "../testkit/story/Story.ts";

const { PullRequests } = Story;

const {
  ACTION_REFERENCE,
  ACTION_REPLY,
  LOCAL_HOST,
  LOCAL_ORIGIN_HOST,
  ORIGIN_HOST,
  makeDetail,
  makeListEntry,
  makePreview,
  makeStack,
  makeSummary,
  turnSignal,
} = PullRequests;

describe("Spec: Pull Requests Routing, Mutations, Optimistic State, Persistence, and Scoped Refreshes", () => {
  describe("cross-environment routing, permissions, and SSH profile verification", () => {
    it.effect(
      "routes across environments with local preference, fallbacks, mid-probe revocation, and scope denial",
      () => {
        const runActionFailure = new PullRequestOperationError({
          operation: "runAction",
          detail: "connection lost after dispatch",
        });
        const routeIdentityFailure = new PullRequestOperationError({
          operation: "routeIdentity",
          detail: "connection lost after dispatch",
        });
        const summaryInput: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          host: "github.com",
          repository: "acme/web",
          number: 7,
        };
        const mergeInput = { ...summaryInput, action: "merge" as const };

        return Story.make({
          name: "pr-routing-journey",
          hosts: [ORIGIN_HOST, LOCAL_HOST, LOCAL_ORIGIN_HOST],
        })(
          PullRequests.setupHost(ORIGIN_HOST, {
            traceLabel: "origin",
            role: "origin",
            summary: makeSummary({ number: 7 }),
          }),
          PullRequests.setupHost(LOCAL_HOST, {
            traceLabel: "local",
            role: "alternate",
            failSummary: runActionFailure,
          }),
          PullRequests.setupHost(LOCAL_ORIGIN_HOST, {
            traceLabel: "localOrigin",
            role: "origin",
            summary: makeSummary({ number: 7 }),
          }),

          // Single environment keeps mutations free of identity lookups.
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          PullRequests.setPermission(ORIGIN_HOST, "read-write"),
          PullRequests.openClient(),
          PullRequests.routeAction(ORIGIN_HOST, mergeInput),
          PullRequests.expectTrace({ nonInvalidationCalls: ["origin:mutation"] }),

          // Connect local alternate: prefers local, passes expectedAccountId, invalidates origin.
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(LOCAL_HOST),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          PullRequests.resetTraces(),
          PullRequests.routeAction(ORIGIN_HOST, mergeInput),
          PullRequests.expectTrace({
            localIdentityInputs: [{ host: "github.com" }],
            mutationCalls: ["local:mutation"],
            includesCall: "origin:invalidate",
            mutationInputs: [{ ...mergeInput, expectedAccountId: "123" }],
          }),

          // Account mismatch falls back to origin before dispatch.
          PullRequests.resetTraces(),
          PullRequests.configureHost(LOCAL_HOST, { routingIdentity: { accountId: "456" } }),
          PullRequests.routeAction(ORIGIN_HOST, mergeInput),
          PullRequests.expectTrace({ mutationCalls: ["origin:mutation"] }),
          PullRequests.configureHost(LOCAL_HOST, { routingIdentity: { accountId: "123" } }),

          // Old origin and old alternate `Unknown request tag` fallbacks.
          ...(["oldOrigin", "oldAlternate"] as const).flatMap((mode) => [
            PullRequests.resetTraces(),
            PullRequests.configureHost(ORIGIN_HOST, {
              unsupportedRouting: mode === "oldOrigin",
            }),
            PullRequests.configureHost(LOCAL_HOST, {
              unsupportedRouting: mode === "oldAlternate",
            }),
            PullRequests.routeAction(ORIGIN_HOST, mergeInput),
            PullRequests.expectTrace({ mutationCalls: ["origin:mutation"] }),
          ]),
          PullRequests.configureHost(ORIGIN_HOST, { unsupportedRouting: false }),
          PullRequests.configureHost(LOCAL_HOST, { unsupportedRouting: false }),

          // Ambiguous mutation failure on local alternate is never retried on origin.
          PullRequests.resetTraces(),
          PullRequests.configureHost(LOCAL_HOST, { failRunAction: runActionFailure }),
          PullRequests.routeAction(ORIGIN_HOST, mergeInput, { allowFailure: true }),
          PullRequests.expectLastResult({ failureEqual: runActionFailure }),
          PullRequests.expectTrace({ mutationCalls: ["local:mutation"] }),
          PullRequests.configureHost(LOCAL_HOST, { failRunAction: null }),

          // Stalled origin invalidation still returns mutation success after timeout.
          PullRequests.resetTraces(),
          PullRequests.configureHost(ORIGIN_HOST, { stallInvalidation: true }),
          PullRequests.forkRouteAction("stalled", ORIGIN_HOST, mergeInput),
          PullRequests.awaitInvalidationStalled(ORIGIN_HOST),
          Story.advance("1 second"),
          PullRequests.joinFork("stalled"),
          PullRequests.expectLastResult("success"),
          PullRequests.expectTrace({
            mutationCalls: ["local:mutation"],
            includesCall: "origin:invalidate",
          }),
          PullRequests.configureHost(ORIGIN_HOST, { stallInvalidation: false }),

          // Mid-probe permission revocation and mid-probe disable both fall back to origin.
          ...(["revoke", "disable"] as const).flatMap((action) => [
            PullRequests.resetTraces(),
            PullRequests.configureHost(LOCAL_HOST, { gateRoutingIdentity: true }),
            PullRequests.forkRouteAction("mid-probe", ORIGIN_HOST, mergeInput),
            PullRequests.awaitProbeStarted(LOCAL_HOST),
            action === "revoke"
              ? PullRequests.setPermission(LOCAL_HOST, "off")
              : Story.Client.setEnabled(LOCAL_HOST, false),
            PullRequests.releaseProbe(LOCAL_HOST),
            PullRequests.joinFork("mid-probe"),
            PullRequests.expectLastResult("success"),
            PullRequests.expectTrace({ mutationCalls: ["origin:mutation"] }),
            PullRequests.configureHost(LOCAL_HOST, { gateRoutingIdentity: false }),
            action === "revoke" && PullRequests.setPermission(LOCAL_HOST, "read-write"),
          ]),
          Story.Client.setEnabled(LOCAL_HOST, true),
          Story.Client.awaitConnected(LOCAL_HOST),

          // Routed write is denied when only the origin has source-control:write scope.
          PullRequests.setGrantedScopes(LOCAL_HOST, []),
          PullRequests.resetTraces(),
          PullRequests.openClient(),
          PullRequests.routeAction(ORIGIN_HOST, mergeInput, { allowFailure: true }),
          PullRequests.expectLastResult({ failureTag: "EnvironmentAuthorizationError" }),
          PullRequests.expectTrace({
            mutationCalls: [],
            hostReceivedAuthSession: LOCAL_HOST,
          }),

          // Local origin fast path, local-ahead-of-local writes, and account rejection preservation.
          Story.Client.setEnabled(ORIGIN_HOST, false),
          Story.Client.registerBearer(LOCAL_ORIGIN_HOST),
          Story.Client.awaitConnected(LOCAL_ORIGIN_HOST),
          PullRequests.setPermission(LOCAL_ORIGIN_HOST, "read-write"),
          PullRequests.openClient(),

          // Fast local source read skips alternate identities with allowStale=false.
          PullRequests.resetTraces(),
          PullRequests.routeSummary(LOCAL_ORIGIN_HOST, summaryInput),
          PullRequests.expectLastResult({ successMatch: { number: 7 } }),
          PullRequests.expectTrace({
            summaryAllowStale: [false],
            calls: ["localOrigin:read"],
          }),

          // Local origin stays ahead of another local environment for writes.
          PullRequests.resetTraces(),
          PullRequests.routeAction(LOCAL_ORIGIN_HOST, mergeInput),
          PullRequests.expectTrace({ mutationCalls: ["localOrigin:mutation"] }),

          // Local source routeIdentity rejection is preserved when alternate accounts differ.
          PullRequests.resetTraces(),
          PullRequests.configureHost(LOCAL_HOST, { routingIdentity: { accountId: "456" } }),
          PullRequests.configureHost(LOCAL_ORIGIN_HOST, {
            failRunActionOnExpectedAccountId: {
              expectedAccountId: "123",
              error: routeIdentityFailure,
            },
          }),
          PullRequests.routeAction(LOCAL_ORIGIN_HOST, mergeInput, { allowFailure: true }),
          PullRequests.expectLastResult({ failureEqual: routeIdentityFailure }),
          PullRequests.expectTrace({
            mutationCalls: ["localOrigin:mutation"],
            mutationInputs: [{ ...mergeInput, expectedAccountId: "123" }],
          }),
        );
      },
    );

    it.effect(
      "blocks cross-environment routing on permission, disable, and unsupported gates",
      () => {
        const unsupported = PullRequests.defineUnsupportedHost(
          "unsupported-environment",
          "http://localhost:3775",
        );
        const failure = new PullRequestOperationError({
          operation: "summary",
          detail: "source failed",
        });
        const ref: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "private/repo",
          number: 7,
        };

        const checkSourceOnly = (readAlso: boolean) => [
          PullRequests.resetTraces(),
          PullRequests.resetRouter("gate"),
          readAlso &&
            PullRequests.routeSummary(ORIGIN_HOST, ref, {
              router: "gate",
              allowFailure: true,
            }),
          readAlso && PullRequests.expectLastResult("failure"),
          PullRequests.routeAction(ORIGIN_HOST, { ...ref, action: "merge" }, { router: "gate" }),
          PullRequests.expectTrace({
            alternateContacted: 0,
            ...(readAlso ? { summaryAllowStale: [undefined] } : {}),
            calls: readAlso ? ["source:read", "source:mutation"] : ["source:mutation"],
          }),
        ];

        return Story.make({
          name: "pr-routing-permission-gates",
          hosts: [ORIGIN_HOST, LOCAL_HOST, unsupported],
        })(
          PullRequests.setupHost(ORIGIN_HOST, {
            traceLabel: "source",
            role: "origin",
            failSummary: failure,
          }),
          PullRequests.setupHost(LOCAL_HOST, { traceLabel: "local", role: "alternate" }),
          PullRequests.setupHost(unsupported, { traceLabel: "unsupported", role: "alternate" }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.Client.awaitConnected(LOCAL_HOST),
          Story.Client.registerBearer(unsupported),
          Story.Client.awaitPhase(unsupported, "available"),
          PullRequests.expectUnsupportedReason(unsupported),
          PullRequests.openClient(),

          // Default (no permissions set)
          ...checkSourceOnly(true),

          // Origin off
          PullRequests.setPermission(ORIGIN_HOST, "off"),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          ...checkSourceOnly(true),

          // Destination off
          PullRequests.setPermission(ORIGIN_HOST, "read-write"),
          PullRequests.setPermission(LOCAL_HOST, "off"),
          ...checkSourceOnly(true),

          // Read-only (blocks writes)
          PullRequests.setPermission(ORIGIN_HOST, "read"),
          PullRequests.setPermission(LOCAL_HOST, "read"),
          ...checkSourceOnly(false),

          // Destination disabled + destination unsupported
          PullRequests.setPermission(ORIGIN_HOST, "read-write"),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          PullRequests.setPermission(unsupported, "read-write"),
          Story.Client.setEnabled(LOCAL_HOST, false),
          ...checkSourceOnly(true),
        );
      },
    );

    it.effect("verifies stored SSH profiles on both origin and destination before routing", () => {
      const sshHost = Story.Host.define("ssh-environment", {
        label: "SSH",
        httpBaseUrl: "https://ssh.example.test",
      });
      const bearerHost = Story.Host.define("bearer-environment", {
        label: "Bearer",
        httpBaseUrl: "https://bearer.example.test",
      });
      const sshProfile = new SshConnectionProfile({
        connectionId: "ssh-1",
        environmentId: sshHost.environmentId,
        label: "SSH",
        target: {
          alias: "work",
          hostname: "work.example.test",
          username: "maria",
          port: 22,
        },
      });
      const mergeInput = {
        projectId: ProjectId.make("project-1"),
        repository: "private/repo",
        number: 7,
        action: "merge" as const,
      };

      return Story.make({
        name: "pr-ssh-profile-verification",
        hosts: [sshHost, bearerHost],
      })(
        PullRequests.setupHost(sshHost, { traceLabel: "ssh", role: "symmetric" }),
        PullRequests.setupHost(bearerHost, { traceLabel: "bearer", role: "symmetric" }),
        PullRequests.registerSshHost(sshHost, {
          profile: sshProfile,
          bearerToken: "ssh-token-1",
        }),
        Story.Client.registerBearer(bearerHost),
        Story.Client.awaitConnected(sshHost),
        Story.Client.awaitConnected(bearerHost),
        PullRequests.setPermission(sshHost, "read-write"),
        PullRequests.setPermission(bearerHost, "read-write"),
        PullRequests.openClient(),

        ...(["origin", "destination"] as const).flatMap((side) => {
          const originHost = side === "origin" ? sshHost : bearerHost;
          return [
            PullRequests.setSymmetricOrigin(originHost, [sshHost, bearerHost]),
            ...(["matching", "changed", "missing", "unavailable", "failed"] as const).flatMap(
              (stored) => [
                PullRequests.configureSshProfile(sshProfile, stored),
                PullRequests.resetTraces(),
                PullRequests.routeAction(originHost, mergeInput, {
                  omitProfileStore: stored === "unavailable",
                }),
                PullRequests.expectTrace({
                  nonInvalidationCalls:
                    stored === "matching"
                      ? ["source-probe", "alternate-probe", "alternate-write"]
                      : ["source-write"],
                }),
              ],
            ),
          ];
        }),
      );
    });

    it.effect("deduplicates concurrent shared metadata probes across cancellation", () => {
      const summary = makeSummary({ number: 7 });
      const summaryRef: PullRequestRef = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/web",
        number: 7,
      };

      return Story.make({
        name: "pr-shared-metadata-probe-dedup",
        hosts: [ORIGIN_HOST, LOCAL_HOST],
      })(
        PullRequests.setupHost(ORIGIN_HOST, {
          traceLabel: "origin",
          role: "origin",
          summary,
        }),
        PullRequests.setupHost(LOCAL_HOST, {
          traceLabel: "local",
          role: "alternate",
          summary,
        }),
        Story.Client.registerBearer(ORIGIN_HOST),
        Story.Client.registerBearer(LOCAL_HOST),
        Story.Client.awaitConnected(ORIGIN_HOST),
        Story.Client.awaitConnected(LOCAL_HOST),
        PullRequests.setPermission(ORIGIN_HOST, "read-write"),
        PullRequests.setPermission(LOCAL_HOST, "read-write"),
        PullRequests.openClient(),

        ...(
          [
            { probe: "origin", cancelled: "first" },
            { probe: "origin", cancelled: "waiter" },
            { probe: "alternate", cancelled: "first" },
            { probe: "alternate", cancelled: "waiter" },
          ] as const
        ).flatMap(({ probe, cancelled }) => {
          const gatedHost = probe === "origin" ? ORIGIN_HOST : LOCAL_HOST;
          const survivor = cancelled === "first" ? "waiter" : "first";
          return [
            PullRequests.resetTraces(),
            PullRequests.configureHost(ORIGIN_HOST, { gateRouting: probe === "origin" }),
            PullRequests.configureHost(LOCAL_HOST, { gateRoutingIdentity: probe === "alternate" }),
            PullRequests.forkRouteSummary("first", ORIGIN_HOST, summaryRef),
            PullRequests.awaitProbeStarted(gatedHost),
            PullRequests.forkRouteSummary("waiter", ORIGIN_HOST, summaryRef),
            probe === "alternate" && PullRequests.awaitSecondOriginProbe(ORIGIN_HOST),
            Story.settle(8),
            PullRequests.interruptFork(cancelled),
            PullRequests.releaseProbe(gatedHost),
            PullRequests.joinFork(survivor),
            PullRequests.expectLastResult({ successMatch: { number: 7 } }),
            PullRequests.expectTrace({ probeCount: cancelled === "first" ? 2 : 1 }),

            // Follow-up read triggers one fresh probe after prior shared probe completed.
            PullRequests.routeSummary(ORIGIN_HOST, summaryRef),
            PullRequests.expectLastResult({ successMatch: { number: 7 } }),
            PullRequests.expectTrace({ probeCount: cancelled === "first" ? 3 : 2 }),
          ];
        }),
      );
    });

    it.effect(
      "preserves source detail metadata, reports draft state, refreshes identity before writes, and invalidates across routers",
      () => {
        const reference: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: 7,
        };
        const hostedReference = { ...reference, host: "github.com", allowStale: false };

        return Story.make({
          name: "pr-routed-detail-metadata-identity-refresh-invalidation",
          hosts: [ORIGIN_HOST, LOCAL_HOST],
        })(
          PullRequests.setupHost(ORIGIN_HOST, {
            traceLabel: "origin",
            role: "origin",
            routingResult: {
              accountId: "123",
              projectTitle: "source project",
              workspaceRoot: "/srv/source/repo",
            },
            holdDetail: true,
            holdSummary: true,
            recordReportState: true,
          }),
          PullRequests.setupHost(LOCAL_HOST, {
            traceLabel: "local",
            role: "alternate",
            routingIdentity: { accountId: "123" },
            detail: makeDetail({
              projectId: ProjectId.make("local-project"),
              projectTitle: "local project",
              workspaceRoot: "/Users/local/repo",
              repository: "acme/web",
              number: 7,
              title: "github title",
              state: "closed",
              isDraft: true,
              updatedAt: "2026-10-10T01:52:36Z",
            }),
            summary: makeSummary({ number: 7 }),
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.Client.awaitConnected(LOCAL_HOST),
          PullRequests.setPermission(ORIGIN_HOST, "read-write"),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          PullRequests.openClient(),

          // Routed detail keeps origin workspace metadata and reports draft state.
          PullRequests.routeDetail(ORIGIN_HOST, reference),
          PullRequests.expectLastResult({
            successMatch: {
              projectId: "project-1",
              projectTitle: "source project",
              workspaceRoot: "/srv/source/repo",
              title: "github title",
              state: "closed",
              isDraft: true,
              updatedAt: "2026-10-10T01:52:36Z",
            },
          }),
          PullRequests.expectReportedState(ORIGIN_HOST, {
            reference,
            state: "closed",
            isDraft: true,
          }),

          // Identity refresh before write and invalidation fanout across routers.
          PullRequests.resetTraces(),
          PullRequests.routeSummary(ORIGIN_HOST, reference, { router: "shared" }),
          PullRequests.configureHost(ORIGIN_HOST, { routingResult: { accountId: "456" } }),
          PullRequests.routeAction(
            ORIGIN_HOST,
            { ...reference, action: "merge" },
            {
              router: "shared",
            },
          ),
          PullRequests.expectTrace({
            identityCountFor: ["origin", 2],
            mutations: [{ environment: "origin", expectedAccountId: "456" }],
            invalidationsContaining: [
              {
                environment: "origin",
                input: { reference: expect.objectContaining(reference) },
              },
              { environment: "origin", input: { reference: hostedReference } },
              { environment: "local", input: { reference: hostedReference } },
              { environment: "origin", input: {} },
              { environment: "local", input: {} },
            ],
          }),

          // Fresh router still fans out ref-scoped and broad invalidations to previously routed alternates.
          PullRequests.resetTraces(),
          PullRequests.routeInvalidate(ORIGIN_HOST, { reference }, { router: "refresh" }),
          PullRequests.expectTrace({
            invalidationsContaining: [
              { environment: "local", input: { reference: hostedReference } },
            ],
          }),
          PullRequests.resetTraces(),
          PullRequests.routeInvalidate(ORIGIN_HOST, {}, { router: "refresh" }),
          PullRequests.expectTrace({
            invalidationsContaining: [{ environment: "local", input: {} }],
          }),
        );
      },
    );
  });

  describe("quick merge safety, head pinning, action replies, and optimistic rollback", () => {
    it.effect(
      "rejects unsafe quick merges without blocking the lane and pins headSha on safe merges",
      () => {
        const ref: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: 1,
        };
        const baseCapabilities = makeDetail().capabilities;
        const baseViewerPermissions = makeDetail().viewerPermissions;

        return Story.make({
          name: "pr-quick-merge-safety-and-head-pinning",
          hosts: [ORIGIN_HOST],
        })(
          PullRequests.setupHost(ORIGIN_HOST, { traceLabel: "origin" }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          PullRequests.openClient(),

          // Every unsafe guard rejects quick merge while keeping the serial action lane moving for close.
          ...(["closed", "draft", "permission", "stack", "method"] as const).flatMap((reason) => [
            PullRequests.resetTraces(),
            PullRequests.configureHost(ORIGIN_HOST, {
              detail: makeDetail({
                state: reason === "closed" ? "closed" : "open",
                isDraft: reason === "draft",
                capabilities: {
                  ...baseCapabilities,
                  actions: ["merge"],
                  stackActions: true,
                },
                viewerPermissions: {
                  ...baseViewerPermissions,
                  actions: reason === "permission" ? [] : ["merge"],
                },
              }),
              stack: reason === "stack" ? makeStack() : null,
            }),
            PullRequests.forkAction(
              "merge",
              ORIGIN_HOST,
              {
                ...ref,
                action: "merge",
                resolveMergeMethod: () => {
                  if (reason === "method") {
                    throw new Error("No merge method is available.");
                  }
                  return "squash";
                },
              },
              { startImmediately: true },
            ),
            PullRequests.forkAction(
              "close",
              ORIGIN_HOST,
              { ...ref, action: "close" },
              { startImmediately: true },
            ),
            PullRequests.joinForks(["merge", "close"]),
            PullRequests.expectForkOutcomes(["Failure", "Success"]),
            PullRequests.expectTrace({ actionNames: ["close"] }),
          ]),

          // Safe quick merge pins judged headSha unless caller already provided one.
          PullRequests.resetTraces(),
          PullRequests.configureHost(ORIGIN_HOST, {
            detail: makeDetail({
              state: "open",
              isDraft: false,
              headSha: "checked-head",
              capabilities: {
                ...baseCapabilities,
                actions: ["merge"],
                stackActions: false,
              },
              viewerPermissions: {
                ...baseViewerPermissions,
                actions: ["merge"],
              },
            }),
            stack: null,
          }),
          PullRequests.runAction(ORIGIN_HOST, {
            ...ref,
            action: "merge",
            resolveMergeMethod: () => "squash",
          }),
          PullRequests.runAction(ORIGIN_HOST, {
            ...ref,
            action: "merge",
            resolveMergeMethod: () => "squash",
            expectedHeadSha: "shown-head",
          }),
          PullRequests.expectTrace({ pinnedHeadShas: ["checked-head", "shown-head"] }),
        );
      },
    );

    it.effect(
      "patches readers from action replies, propagates detail mergeability, and guards against late pre-mutation refreshes",
      () => {
        const target = { environmentId: ORIGIN_HOST.environmentId, input: ACTION_REFERENCE };

        return Story.make({
          name: "pr-action-replies-mergeability-and-stale-refresh-guard",
          hosts: [ORIGIN_HOST],
        })(
          PullRequests.setupHost(ORIGIN_HOST, {
            refreshStream: "silent",
            detail: makeDetail({ mergeability: "conflicting", observedAt: 300 }),
            preview: makePreview({ state: "open", isDraft: true, observedAt: 100 }),
            summary: makeSummary({ state: "open", isDraft: true, observedAt: 100 }),
            listRow: makeListEntry({ observedAt: 100 }),
            listEmptyForMerged: true,
            runActionReply: "update-detail-merged",
            actionReply: ACTION_REPLY,
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),

          // 1. Propagate detail mergeability to open list only when branches still match.
          PullRequests.openClient(),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "list", as: "list", input: { state: "open" } },
            { kind: "detail", as: "detail", input: ACTION_REFERENCE },
          ]),
          PullRequests.expectListEntries("list", [{ mergeability: "conflicting" }]),
          PullRequests.configureHost(ORIGIN_HOST, {
            patchDetail: {
              baseBranch: "release",
              mergeability: "mergeable",
              observedAt: 400,
            },
          }),
          PullRequests.refreshAtom("detail", { execute: true }),
          PullRequests.expectListEntries("list", [{ mergeability: "conflicting" }]),
          PullRequests.closeClient(),

          // 2. Patch mounted readers & lists from action reply and refetch unmatched merged list.
          PullRequests.configureHost(ORIGIN_HOST, {
            detail: makeDetail({ state: "open", isDraft: true, observedAt: 100 }),
            listRow: makeListEntry({ state: "open", isDraft: true, observedAt: 100 }),
          }),
          PullRequests.openClient({ clearCache: true, trackAnswers: true }),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "detail", as: "detail", input: ACTION_REFERENCE },
            { kind: "preview", as: "preview", input: ACTION_REFERENCE },
            { kind: "linkedSummary", as: "summary", input: ACTION_REFERENCE },
            { kind: "list", as: "all", input: { state: "all" } },
            {
              kind: "list",
              as: "openDrafts",
              input: { state: "open", filters: { draft: "only" } },
            },
            { kind: "list", as: "merged", input: { state: "merged" } },
            { kind: "list", as: "literal", input: { state: "all", query: "is:draft" } },
          ]),
          PullRequests.resetReads(ORIGIN_HOST),
          PullRequests.runAction(ORIGIN_HOST, { ...ACTION_REFERENCE, action: "merge" }),
          PullRequests.expectLastResult({ successEqual: ACTION_REPLY }),
          PullRequests.expectAtoms(["detail", "preview", "summary"], {
            state: "merged",
            isDraft: false,
            title: "Ship it",
          }),
          PullRequests.expectListEntries("all", [
            { state: "merged", isDraft: false, observedAt: 100 },
          ]),
          PullRequests.expectListEntries("openDrafts", []),
          PullRequests.expectListEntries("literal", [{ state: "merged", isDraft: false }]),
          PullRequests.expectActionReplies([{ target, reply: ACTION_REPLY }]),
          PullRequests.expectPersistedQueryCache(
            ORIGIN_HOST,
            "environment-data:pull-requests:linked-summary",
            ACTION_REFERENCE,
            { state: "merged" },
          ),
          PullRequests.expectListAnswersContain({ state: "merged" }),
          PullRequests.awaitResult("merged", { suspendOnWaiting: true }),
          PullRequests.expectHostStats(ORIGIN_HOST, { readLog: ["list:merged"] }),
          PullRequests.closeClient(),

          // 3. Keep action reply when a pre-mutation detail refresh answers late.
          PullRequests.resetReads(ORIGIN_HOST),
          PullRequests.configureHost(ORIGIN_HOST, {
            detail: makeDetail({ state: "open", isDraft: false, observedAt: 100 }),
            gateDetailOnRead: 2,
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(
            ORIGIN_HOST,
            [{ kind: "detail", as: "detail", input: ACTION_REFERENCE }],
            { load: "getResultSuspend" },
          ),
          PullRequests.refreshAtom("detail"),
          PullRequests.awaitDetailStalled(ORIGIN_HOST),
          PullRequests.runAction(ORIGIN_HOST, { ...ACTION_REFERENCE, action: "merge" }),
          PullRequests.releaseDetailStall(ORIGIN_HOST),
          PullRequests.awaitResult("detail", { suspendOnWaiting: true }),
          PullRequests.expectAtom("detail", { state: "merged" }),
        );
      },
    );

    it.effect(
      "applies optimistic updates for actions, title, labels, and checks, and rolls back cleanly on host refusal",
      () => {
        const existingLabel = { name: "existing", color: "111111" };
        const addedLabel = { name: "new", color: "abcdef" };

        const actionCases = [
          ["close", { state: "closed" as const }, "open" as const],
          ["reopen", { state: "open" as const }, "closed" as const],
          ["ready", { isDraft: false }, "open" as const],
          ["draft", { isDraft: true }, "open" as const],
          ["enable-auto-merge", { autoMergeEnabled: true }, "open" as const],
          ["disable-auto-merge", { autoMergeEnabled: false }, "open" as const],
        ] as const;

        return Story.make({
          name: "pr-optimistic-updates-and-rollback",
          hosts: [ORIGIN_HOST],
        })(
          PullRequests.setupHost(ORIGIN_HOST, {
            refreshStream: "silent",
            incrementObservedAtOnRead: true,
            gateMutations: true,
            runActionReply: "summary-reply",
            updateMutatesFixtures: true,
            holdChecksAfterFirst: true,
            labelCandidates: {
              candidates: [
                { ...existingLabel, description: null, isApplied: true },
                { ...addedLabel, description: null, isApplied: false },
              ],
              truncated: false,
            },
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),

          // 1. Show all 6 optimistic action transitions before host replies.
          ...actionCases.flatMap(([action, shown, from]) => {
            const autoMergeFields =
              action === "disable-auto-merge"
                ? {
                    mergeQueue: { position: 1, state: "queued" as const },
                    autoMergeMethod: "squash" as const,
                  }
                : {};
            const summaryFixture = makeSummary({
              state: from,
              isDraft: action === "ready",
              autoMergeEnabled: action === "disable-auto-merge",
              ...autoMergeFields,
            });
            const optimisticReaders = action.includes("auto-merge")
              ? ["detail"]
              : ["detail", "preview", "summary"];

            return [
              PullRequests.configureHost(ORIGIN_HOST, {
                gateMutations: true,
                failRunAction: null,
                summary: summaryFixture,
                detail: makeDetail({
                  state: from,
                  isDraft: action === "ready",
                  autoMergeEnabled: action === "disable-auto-merge",
                  ...autoMergeFields,
                }),
                preview: makePreview({ state: from, isDraft: action === "ready" }),
                listRow: makeListEntry({ state: from, isDraft: action === "ready" }),
                actionReply: {
                  ...summaryFixture,
                  ...shown,
                  updatedAt: "2026-10-27T10:00:00Z",
                  observedAt: 200,
                },
              }),
              PullRequests.openClient({ clearCache: true }),
              PullRequests.mount(ORIGIN_HOST, [
                { kind: "detail", as: "detail", input: ACTION_REFERENCE },
                { kind: "preview", as: "preview", input: ACTION_REFERENCE },
                { kind: "linkedSummary", as: "summary", input: ACTION_REFERENCE },
                { kind: "list", as: "list", input: { state: from } },
              ]),
              PullRequests.resetReads(ORIGIN_HOST),
              PullRequests.forkAction("acting", ORIGIN_HOST, { ...ACTION_REFERENCE, action }),
              PullRequests.awaitMutationSent(ORIGIN_HOST),
              PullRequests.expectAtoms(optimisticReaders, shown),
              PullRequests.expectListEntries(
                "list",
                "state" in shown ? [] : "isDraft" in shown ? [shown] : { length: 1 },
              ),
              PullRequests.releaseMutation(ORIGIN_HOST),
              PullRequests.joinFork("acting"),
              action === "reopen" ? PullRequests.awaitSettled("detail") : Story.settle(4),
              PullRequests.expectAtom("detail", {
                ...shown,
                updatedAt: "2026-10-27T10:00:00Z",
              }),
              action === "disable-auto-merge" &&
                PullRequests.expectAtomAbsentProperties("summary", [
                  "mergeQueue",
                  "autoMergeMethod",
                ]),
              PullRequests.expectHostStats(ORIGIN_HOST, {
                totalReads: action === "reopen" ? 1 : 0,
              }),
              PullRequests.closeClient(),
            ];
          }),

          // 2. Roll back refused close without persisting optimistic state.
          PullRequests.configureHost(ORIGIN_HOST, {
            gateMutations: true,
            detail: makeDetail({ state: "open", isDraft: false, observedAt: 100 }),
            listRow: makeListEntry({ state: "open", isDraft: false, observedAt: 100 }),
            failRunAction: new PullRequestOperationError({
              operation: "runAction",
              detail: "You cannot close this pull request.",
            }),
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "detail", as: "detail", input: ACTION_REFERENCE },
            { kind: "list", as: "list", input: { state: "open" } },
          ]),
          PullRequests.forkAction("acting", ORIGIN_HOST, { ...ACTION_REFERENCE, action: "close" }),
          PullRequests.awaitMutationSent(ORIGIN_HOST),
          PullRequests.expectAtom("detail", { state: "closed" }),
          PullRequests.expectHeldHostAnswerEntries(
            "list",
            ORIGIN_HOST,
            { state: "open" },
            ACTION_REFERENCE,
            [],
          ),
          PullRequests.releaseMutation(ORIGIN_HOST),
          PullRequests.joinFork("acting"),
          PullRequests.expectLastResult("failure"),
          PullRequests.expectAtom("detail", { state: "open" }),
          PullRequests.expectListEntries("list", [{ state: "open" }]),
          PullRequests.expectHeldHostAnswerEntries(
            "list",
            ORIGIN_HOST,
            { state: "open" },
            ACTION_REFERENCE,
            [{ state: "open" }],
          ),
          PullRequests.expectQueryCacheExcludes('"closed"'),
          PullRequests.closeClient(),

          // 3. Show title edits optimistically and keep only when accepted.
          ...(["refused", "accepted"] as const).flatMap((outcome) => {
            const expected = outcome === "refused" ? "Original" : "Edited";
            return [
              PullRequests.resetReads(ORIGIN_HOST),
              PullRequests.configureHost(ORIGIN_HOST, {
                gateMutations: true,
                failUpdate:
                  outcome === "refused"
                    ? new PullRequestOperationError({
                        operation: "update",
                        detail: "Title update refused.",
                      })
                    : null,
                detail: makeDetail({ state: "open", title: "Original", observedAt: 0 }),
                preview: makePreview({ state: "open", title: "Original", observedAt: 0 }),
                listRow: makeListEntry({
                  state: "open",
                  title: "Original",
                  updatedAt: ACTION_REPLY.updatedAt,
                }),
              }),
              PullRequests.openClient({
                clearCache: true,
                trackHeld: { listInput: { state: "open" }, initialTitle: "Original" },
              }),
              PullRequests.mount(ORIGIN_HOST, [
                { kind: "detail", as: "detail", input: ACTION_REFERENCE },
                { kind: "preview", as: "preview", input: ACTION_REFERENCE },
                { kind: "list", as: "list", input: { state: "open" } },
                {
                  kind: "retainedList",
                  as: "retained",
                  fromList: "list",
                  input: { state: "open" },
                },
              ]),
              PullRequests.forkUpdate("editing", ORIGIN_HOST, {
                ...ACTION_REFERENCE,
                title: "Edited",
              }),
              PullRequests.awaitMutationSent(ORIGIN_HOST),
              PullRequests.expectAtoms(["detail", "preview"], { title: "Edited" }),
              PullRequests.expectListEntries("list", [{ title: "Edited" }]),
              PullRequests.expectSummaryPendingEditTitle(ORIGIN_HOST, ACTION_REFERENCE, "Edited"),
              PullRequests.releaseMutation(ORIGIN_HOST),
              PullRequests.joinFork("editing"),
              PullRequests.expectAtoms(["detail", "preview"], { title: expected }),
              PullRequests.expectListEntries("list", [{ title: expected }]),
              PullRequests.expectSummaryPendingEditTitle(ORIGIN_HOST, ACTION_REFERENCE, expected),
              PullRequests.expectObservedTitle(expected),
              PullRequests.expectHeldEntries([{ title: expected }]),
              PullRequests.expectRetainedEntries("retained", [{ title: expected }]),
              PullRequests.expectHostStats(ORIGIN_HOST, { totalReads: 3 }),
              PullRequests.closeClient(),
            ];
          }),

          // 4. Keep label edits on retained rows only when accepted.
          ...(["refused", "accepted"] as const).flatMap((outcome) => {
            const expectedLabels =
              outcome === "refused" ? [existingLabel] : [existingLabel, addedLabel];
            return [
              PullRequests.configureHost(ORIGIN_HOST, {
                gateMutations: true,
                failSetLabels:
                  outcome === "refused"
                    ? new PullRequestOperationError({
                        operation: "setLabels",
                        detail: "Label update refused.",
                      })
                    : null,
                detail: makeDetail({ state: "open", labels: [existingLabel] }),
              }),
              PullRequests.openClient({
                clearCache: true,
                trackHeld: {
                  listInput: { state: "open" },
                  initialEntries: [makeListEntry({ labels: [existingLabel] })],
                },
              }),
              PullRequests.mount(ORIGIN_HOST, [
                { kind: "retainedList", as: "retained", input: { state: "open" } },
                { kind: "detail", as: "detail", input: ACTION_REFERENCE },
                { kind: "labelCandidates", as: "candidates", input: ACTION_REFERENCE },
              ]),
              PullRequests.forkSetLabels("labelling", ORIGIN_HOST, {
                ...ACTION_REFERENCE,
                labels: ["new"],
                applied: true,
              }),
              PullRequests.awaitMutationSent(ORIGIN_HOST),
              PullRequests.expectAtom("detail", { labels: [existingLabel, addedLabel] }),
              PullRequests.expectCandidateApplied("candidates", [true, true]),
              PullRequests.releaseMutation(ORIGIN_HOST),
              PullRequests.joinFork("labelling"),
              PullRequests.expectLastResult(outcome === "refused" ? "failure" : "success"),
              outcome === "refused" && PullRequests.awaitSettled("candidates"),
              PullRequests.expectHeldEntries([{ labels: expectedLabels }]),
              PullRequests.expectRetainedEntries("retained", [{ labels: expectedLabels }]),
              PullRequests.expectAtom("detail", { labels: expectedLabels }),
              PullRequests.expectCandidateApplied(
                "candidates",
                outcome === "refused" ? [true, false] : [true, true],
              ),
              PullRequests.closeClient(),
            ];
          }),

          // 5. Keep closed state in checks panel while re-read stays pending.
          PullRequests.configureHost(ORIGIN_HOST, {
            gateMutations: true,
            failRunAction: null,
            holdChecksAfterFirst: true,
            actionReply: { ...ACTION_REPLY, state: "closed" },
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "checks", as: "checks", input: ACTION_REFERENCE },
          ]),
          PullRequests.forkAction("acting", ORIGIN_HOST, { ...ACTION_REFERENCE, action: "close" }),
          PullRequests.awaitMutationSent(ORIGIN_HOST),
          PullRequests.expectAtom("checks", { state: "closed" }),
          PullRequests.releaseMutation(ORIGIN_HOST),
          PullRequests.joinFork("acting"),
          PullRequests.expectAtom("checks", { state: "closed" }),
        );
      },
    );
  });

  describe("cold-start stack persistence and open-detail host-edit refresh", () => {
    it.effect(
      "paints persisted stack immediately on cold restart and refreshes open merged detail after 60s",
      () => {
        const simpleRef: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: 1,
        };

        return Story.make({
          name: "pr-cold-start-stack-and-merged-detail-refresh",
          hosts: [ORIGIN_HOST],
        })(
          PullRequests.setupHost(ORIGIN_HOST, {
            refreshStream: "silent",
            stack: null,
            detail: makeDetail({ body: "Old description", state: "merged" }),
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),

          // Populate persisted null stack answer before cold restart.
          PullRequests.openClient(),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "stack", as: "stack", input: ACTION_REFERENCE },
          ]),
          PullRequests.expectStackAnswered("stack", true),
          PullRequests.configureHost(ORIGIN_HOST, { holdStack: true }),
          PullRequests.closeClient(),

          // Cold restart paints saved null stack immediately while host read stays pending.
          Story.Client.restart(),
          Story.Client.awaitConnected(ORIGIN_HOST),
          PullRequests.openClient(),
          PullRequests.mount(
            ORIGIN_HOST,
            [{ kind: "stack", as: "stack", input: ACTION_REFERENCE }],
            { load: "none" },
          ),
          PullRequests.awaitStackReadSent(ORIGIN_HOST),
          PullRequests.expectAtom("stack", { _tag: "Success", value: null }, { raw: true }),
          PullRequests.expectStackAnswered("stack", false),
          PullRequests.closeClient(),

          // Open merged detail refreshes description after >60s.
          PullRequests.useFakeTimers(),
          PullRequests.openClient(),
          PullRequests.mount(ORIGIN_HOST, [{ kind: "detail", as: "detail", input: simpleRef }], {
            load: "getResult",
          }),
          PullRequests.expectAtom("detail", { body: "Old description" }),
          PullRequests.watchAtom(
            "detail",
            (value) => (value as { readonly body?: string }).body === "New description",
          ),
          PullRequests.configureHost(ORIGIN_HOST, {
            detail: makeDetail({ body: "New description", state: "merged" }),
          }),
          PullRequests.advanceFakeTimers(60_000),
          PullRequests.expectHostStats(ORIGIN_HOST, { detail: 1 }),
          PullRequests.advanceFakeTimers(5_000),
          PullRequests.awaitWatchedAtom("detail"),
          PullRequests.expectHostStats(ORIGIN_HOST, { detail: 2 }),
        );
      },
    );
  });

  describe("shared refresh streams, multi-client sync, scoped filtering, and linked-thread refreshes", () => {
    it.effect(
      "shares refresh streams across readers and clients, filters scoped refreshes, and narrows serving projects",
      () => {
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const p3 = ProjectId.make("project-3");
        const p4 = ProjectId.make("project-4");
        const ref1: PullRequestRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "acme/web",
          number: 1,
        };
        const ref2: PullRequestRef = { ...ref1, number: 2 };
        const crossRef: PullRequestRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "external/oss",
          number: 9,
        };

        return Story.make({
          name: "pr-refresh-streams-and-scoped-narrowing",
          hosts: [ORIGIN_HOST],
        })(
          PullRequests.setupHost(ORIGIN_HOST, {
            refreshStream: "hub",
            summary: makeSummary({ title: "Original title", state: "open" }),
            detail: makeDetail({ title: "Original title", state: "open", observedAt: 100 }),
            listRow: makeListEntry({ state: "open" }),
            listEmptyWhenProjectScoped: true,
            runActionReply: "update-state-and-push-refresh",
            crossRepo: {
              repository: crossRef.repository,
              servingProject: p3,
              previewTitle: "External OSS PR",
              previewUrl: "https://github.example.com/external/oss/pull/9",
            },
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),

          // 1. Independently created PR readers share one refresh stream.
          PullRequests.openClient(),
          PullRequests.mount(
            ORIGIN_HOST,
            [
              {
                kind: "linkedSummary",
                as: "summary",
                input: ref1,
                standaloneRefreshes: true,
              },
              { kind: "detail", as: "detail", input: ref1 },
            ],
            { load: "getResult" },
          ),
          PullRequests.expectAtoms(["summary", "detail"], { title: "Original title" }),
          PullRequests.awaitRefreshSubscription(ORIGIN_HOST, 1),
          PullRequests.pushRefresh(ORIGIN_HOST, 0),
          PullRequests.awaitRefreshesResult(ORIGIN_HOST),
          PullRequests.expectHostStats(ORIGIN_HOST, { refreshSubscriptions: 1 }),

          PullRequests.configureHost(ORIGIN_HOST, {
            summary: makeSummary({ title: "Updated title", state: "open" }),
            detail: makeDetail({ title: "Updated title", state: "open", observedAt: 100 }),
          }),
          PullRequests.pushRefresh(ORIGIN_HOST, 1),
          PullRequests.awaitAtomMatch(
            "summary",
            (value) => (value as { readonly title?: string }).title === "Updated title",
          ),
          PullRequests.awaitAtomMatch(
            "detail",
            (value) => (value as { readonly title?: string }).title === "Updated title",
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, { refreshSubscriptions: 1 }),
          PullRequests.closeClient(),

          // 2. Propagate close, reopen, and merge from writer client to untouched reader client.
          PullRequests.rememberRefreshSubscriptions(ORIGIN_HOST),
          PullRequests.openClient({ name: "writer", clearCache: true }),
          PullRequests.openClient({ name: "reader" }),
          PullRequests.mount(
            ORIGIN_HOST,
            [
              { kind: "detail", as: "detail", input: ACTION_REFERENCE },
              { kind: "linkedSummary", as: "summary", input: ACTION_REFERENCE },
              { kind: "list", as: "list", input: { state: "all" } },
            ],
            { client: "reader" },
          ),
          PullRequests.awaitRefreshSubscription(ORIGIN_HOST),
          ...(
            [
              ["close", "closed"],
              ["reopen", "open"],
              ["merge", "merged"],
            ] as const
          ).flatMap(([action, expected]) => [
            PullRequests.runAction(
              ORIGIN_HOST,
              { ...ACTION_REFERENCE, action },
              { client: "writer" },
            ),
            PullRequests.awaitAtomMatch(
              "detail",
              (value) => (value as { readonly state?: string }).state === expected,
              { client: "reader" },
            ),
            PullRequests.awaitAtomMatch(
              "summary",
              (value) => (value as { readonly state?: string }).state === expected,
              { client: "reader" },
            ),
            PullRequests.awaitAtomMatch(
              "list",
              (value) =>
                (value as { readonly entries?: ReadonlyArray<{ readonly state?: string }> })
                  .entries?.[0]?.state === expected,
              { client: "reader" },
            ),
          ]),
          PullRequests.closeClient("writer"),
          PullRequests.closeClient("reader"),

          // 3. Filter scoped turn, turn-pushed, mutation, and legacy signals.
          PullRequests.resetTraces(),
          PullRequests.configureHost(ORIGIN_HOST, {
            detail: makeDetail({ title: "Updated title", state: "open", observedAt: 100 }),
            listRow: makeListEntry({ state: "open" }),
          }),
          PullRequests.rememberRefreshSubscriptions(ORIGIN_HOST),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "detail", as: "detail1", input: ref1 },
            { kind: "detail", as: "detail2", input: ref2 },
            { kind: "activity", as: "activity", input: ref1 },
            { kind: "list", as: "listP1", input: { state: "open", projectId: p1 } },
            { kind: "list", as: "listP2", input: { state: "open", projectId: p2 } },
            { kind: "listStats", as: "listStats", input: { refs: [ref1] } },
          ]),
          PullRequests.awaitRefreshSubscription(ORIGIN_HOST),
          PullRequests.expectHostStats(ORIGIN_HOST, {
            refreshSubscribedInputs: [{ scoped: true }],
            detailByNumber: { 1: 1, 2: 1 },
            activity: 1,
            listByProject: { [p1]: 1, [p2]: 1 },
            listStats: 1,
          }),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
            { revision: 1, scope: { projectId: p1 }, reason: "turn" },
            1,
            ["detail1", "detail2", "activity", "listP1", "listP2", "listStats"],
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, {
            detailByNumber: { 1: 2, 2: 2 },
            activity: 2,
            listByProject: { [p1]: 1, [p2]: 1 },
            listStats: 2,
          }),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
            { revision: 2, scope: { projectId: p2 }, reason: "turn-pushed" },
            2,
            ["detail1", "detail2", "activity", "listP1", "listP2", "listStats"],
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, {
            detailByNumber: { 1: 2, 2: 2 },
            activity: 2,
            listByProject: { [p1]: 1, [p2]: 2 },
            listStats: 2,
          }),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
            {
              revision: 3,
              scope: {
                projectId: p1,
                projectIds: [p1],
                repositories: [{ host: "github.example.com", repository: "acme/web" }],
                reference: ref1,
              },
              reason: "mutation",
            },
            3,
            ["detail1", "detail2", "activity", "listP1", "listP2", "listStats"],
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, {
            detailByNumber: { 1: 3, 2: 2 },
            activity: 3,
            listByProject: { [p1]: 2, [p2]: 2 },
            listStats: 3,
          }),

          PullRequests.publishRefresh(ORIGIN_HOST, 4, 4, [
            "detail1",
            "detail2",
            "activity",
            "listP1",
            "listP2",
            "listStats",
          ]),
          PullRequests.expectHostStats(ORIGIN_HOST, {
            detailByNumber: { 1: 4, 2: 3 },
            activity: 4,
            listByProject: { [p1]: 3, [p2]: 3 },
            listStats: 4,
          }),
          PullRequests.closeClient(),

          // 4. Refresh sibling checkout lists and cross-project serving project p3.
          PullRequests.resetReads(ORIGIN_HOST),
          PullRequests.configureHost(ORIGIN_HOST, {
            crossRepo: { repository: crossRef.repository, servingProject: p3 },
          }),
          PullRequests.rememberRefreshSubscriptions(ORIGIN_HOST),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "list", as: "listP1", input: { state: "open", projectId: p1 } },
            { kind: "list", as: "listP2", input: { state: "open", projectId: p2 } },
            { kind: "list", as: "listP3", input: { state: "open", projectId: p3 } },
            { kind: "detail", as: "crossDetail", input: crossRef },
            { kind: "activity", as: "activity", input: crossRef },
          ]),
          PullRequests.awaitRefreshSubscription(ORIGIN_HOST),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
            {
              revision: 1,
              scope: {
                projectId: p1,
                projectIds: [p1, p2],
                repositories: [{ host: "github.example.com", repository: "acme/web" }],
                reference: ref1,
              },
              reason: "mutation",
            },
            1,
            ["listP1", "listP2", "listP3", "crossDetail", "activity"],
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, {
            listByProject: { [p1]: 2, [p2]: 2, [p3]: 1 },
            crossDetail: 1,
            activity: 1,
          }),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
            turnSignal(2, p3, "github.example.com", "acme/api"),
            2,
            ["listP1", "listP2", "listP3", "crossDetail", "activity"],
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, {
            listByProject: { [p1]: 2, [p2]: 2, [p3]: 1 },
            crossDetail: 2,
            activity: 2,
          }),
          PullRequests.closeClient(),

          // 5. Narrow standalone stack and activity readers once detail or preview reveals serving project p2.
          PullRequests.configureHost(ORIGIN_HOST, {
            crossRepo: { repository: crossRef.repository, servingProject: p2 },
          }),
          ...(["stack-detail", "activity-preview"] as const).flatMap((pair) => {
            const isStack = pair === "stack-detail";
            const standaloneKey = isStack ? "stack" : "activity";
            const revealerKey = isStack ? "crossDetail" : "preview";
            return [
              PullRequests.resetReads(ORIGIN_HOST),
              PullRequests.rememberRefreshSubscriptions(ORIGIN_HOST),
              PullRequests.openClient({ clearCache: true }),
              PullRequests.mount(ORIGIN_HOST, [
                isStack
                  ? { kind: "stack", as: "standalone", input: crossRef, withRefreshes: true }
                  : { kind: "activity", as: "standalone", input: crossRef },
              ]),
              PullRequests.awaitRefreshSubscription(ORIGIN_HOST),
              PullRequests.expectHostStats(ORIGIN_HOST, { [standaloneKey]: 1 }),

              PullRequests.publishRefresh(
                ORIGIN_HOST,
                turnSignal(1, p2, "github.example.com", "acme/api"),
                1,
                ["standalone"],
              ),
              PullRequests.expectHostStats(ORIGIN_HOST, { [standaloneKey]: 2 }),

              PullRequests.publishRefresh(
                ORIGIN_HOST,
                turnSignal(2, p4, "gitlab.example.com", "acme/ops"),
                2,
                ["standalone"],
              ),
              PullRequests.expectHostStats(ORIGIN_HOST, { [standaloneKey]: 2 }),

              PullRequests.mount(ORIGIN_HOST, [
                isStack
                  ? { kind: "detail", as: "revealer", input: crossRef }
                  : { kind: "previewCard", as: "revealer", input: crossRef },
              ]),
              PullRequests.expectHostStats(ORIGIN_HOST, { [revealerKey]: 1 }),

              PullRequests.publishRefresh(
                ORIGIN_HOST,
                turnSignal(3, p3, "github.example.com", "acme/other"),
                3,
                ["standalone", "revealer"],
              ),
              PullRequests.expectHostStats(ORIGIN_HOST, {
                [standaloneKey]: 2,
                [revealerKey]: 1,
              }),

              PullRequests.publishRefresh(
                ORIGIN_HOST,
                turnSignal(4, p2, "github.example.com", "acme/api"),
                4,
                ["standalone", "revealer"],
              ),
              PullRequests.expectHostStats(ORIGIN_HOST, {
                [standaloneKey]: 3,
                [revealerKey]: 2,
              }),
              PullRequests.closeClient(),
            ];
          }),
        );
      },
    );

    it.effect(
      "narrows alternate-routed linked summaries on fallback and shares linked-thread refresh streams across reconnect",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
          capabilities: { repositoryIdentity: true, linkedThreadRefreshes: true },
        });
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const p3 = ProjectId.make("project-3");
        const p4 = ProjectId.make("project-4");
        const crossRef: PullRequestRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "external/oss",
          number: 9,
        };

        return Story.make({
          name: "pr-routed-summary-narrowing-and-linked-thread-stream",
          hosts: [origin, LOCAL_HOST],
        })(
          PullRequests.setupHost(origin, {
            traceLabel: "origin",
            role: "origin",
            refreshStream: "hub",
            linkedThreadRefreshStream: true,
            incrementObservedAtOnRead: true,
            routingResult: {
              host: "github.example.com",
              viewer: "maria",
              accountId: "123",
              projectTitle: "Origin checkout P2",
              workspaceRoot: "/srv/p2",
            },
            summary: makeSummary({
              projectId: p2,
              repository: crossRef.repository,
              number: crossRef.number,
              state: "open",
              observedAt: 200,
            }),
          }),
          PullRequests.setupHost(LOCAL_HOST, {
            traceLabel: "local",
            role: "alternate",
            incrementObservedAtOnRead: true,
            routingIdentity: {
              host: "github.example.com",
              viewer: "maria",
              accountId: "123",
            },
            summary: makeSummary({
              projectId: ProjectId.make("local-project"),
              repository: crossRef.repository,
              number: crossRef.number,
              state: "open",
              observedAt: 100,
            }),
          }),
          Story.Client.registerBearer(origin),
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(origin),
          Story.Client.awaitConnected(LOCAL_HOST),

          // 1. Alternate-routed linked summaries stay refreshable and narrow on origin fallback.
          PullRequests.setPermission(origin, "read-write"),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          PullRequests.openClient(),
          PullRequests.mount(origin, [{ kind: "linkedSummary", as: "summary", input: crossRef }]),
          PullRequests.expectAtom("summary", { projectId: p1 }),
          PullRequests.awaitRefreshSubscription(origin, 1),
          PullRequests.expectHostStats(LOCAL_HOST, { summary: 1 }),
          PullRequests.expectHostStats(origin, { summary: 0 }),

          PullRequests.publishRefresh(
            origin,
            turnSignal(1, p2, "github.example.com", "acme/api"),
            1,
            ["summary"],
          ),
          PullRequests.expectHostStats(LOCAL_HOST, { summary: 2 }),

          PullRequests.publishRefresh(
            origin,
            turnSignal(2, p4, "gitlab.example.com", "acme/ops"),
            2,
            ["summary"],
          ),
          PullRequests.expectHostStats(LOCAL_HOST, { summary: 2 }),

          // Alternate failure falls back to origin and narrows future refreshes to origin's serving project p2.
          PullRequests.configureHost(LOCAL_HOST, {
            failSummary: new PullRequestOperationError({
              operation: "summary",
              detail: "alternate unavailable",
            }),
          }),
          PullRequests.publishRefresh(
            origin,
            turnSignal(3, p2, "github.example.com", "acme/api"),
            3,
            ["summary"],
          ),
          PullRequests.expectHostStats(origin, { summary: 1 }),
          PullRequests.expectAtom("summary", { projectId: p2 }),

          PullRequests.publishRefresh(
            origin,
            turnSignal(4, p3, "github.example.com", "acme/other"),
            4,
            ["summary"],
          ),
          PullRequests.expectHostStats(origin, { summary: 1 }),

          PullRequests.publishRefresh(
            origin,
            turnSignal(5, p2, "github.example.com", "acme/api"),
            5,
            ["summary"],
          ),
          PullRequests.expectHostStats(origin, { summary: 2 }),
          PullRequests.closeClient(),

          // 2. Share linked-thread refresh stream across PR and issue atoms, dedup, reconnect, and ref-scope PR refreshes.
          PullRequests.setPermission(origin, "off"),
          PullRequests.openClient(),
          PullRequests.awaitSessionCapability(origin, "linkedThreadRefreshes"),
          PullRequests.mount(
            origin,
            [
              { kind: "linkedThreads", as: "prLinked", input: ACTION_REFERENCE },
              {
                kind: "issueLinkedThreads",
                as: "issueLinked",
                input: {
                  tracker: IssueTrackerKind.make("github"),
                  host: "github.com",
                  scope: "acme/web",
                  key: "42",
                },
              },
            ],
            { load: "none" },
          ),
          PullRequests.takeLinkedThreadReads(origin, "both"),
          PullRequests.awaitLinkedThreadSubscription(origin, 1),
          PullRequests.expectHostStats(origin, { linkedThreadSubscriptions: 1 }),

          PullRequests.pushLinkedThreadRefresh(origin, 1),
          PullRequests.takeLinkedThreadReads(origin, "both"),
          PullRequests.expectHostStats(origin, { linkedThreadSubscriptions: 1 }),

          // Re-emitting config snapshot and duplicate revision 1 within the same session must not refetch.
          PullRequests.reemitServerConfig(origin),
          PullRequests.pushLinkedThreadRefresh(origin, 1),
          Story.settle(8),
          PullRequests.expectNoLinkedThreadReads(origin),

          // Reconnect resets session dedup so revision 1 refreshes both queries again.
          PullRequests.rememberRefreshSubscriptions(origin),
          PullRequests.reconnect(origin, { advanceDuration: "2 seconds", minGeneration: 2 }),
          PullRequests.awaitLinkedThreadSubscription(origin, 2),
          PullRequests.takeLinkedThreadReads(origin, "both"),
          PullRequests.expectHostStats(origin, { linkedThreadSubscriptions: 2 }),

          PullRequests.pushLinkedThreadRefresh(origin, 1),
          PullRequests.takeLinkedThreadReads(origin, "both"),
          Story.settle(4),
          PullRequests.expectNoLinkedThreadReads(origin),

          // Ref-scoped PR refresh ignores other PRs and updates only this PR's linked threads.
          PullRequests.awaitRefreshSubscription(origin),
          PullRequests.publishRefresh(
            origin,
            {
              revision: 1,
              scope: {
                projectId: ACTION_REFERENCE.projectId,
                reference: { ...ACTION_REFERENCE, number: 2 },
              },
              reason: "mutation",
            },
            1,
            ["prLinked", "issueLinked"],
          ),
          PullRequests.expectNoLinkedThreadReads(origin),

          PullRequests.publishRefresh(
            origin,
            {
              revision: 2,
              scope: {
                projectId: ACTION_REFERENCE.projectId,
                reference: ACTION_REFERENCE,
              },
              reason: "mutation",
            },
            2,
            ["prLinked", "issueLinked"],
          ),
          PullRequests.takeLinkedThreadReads(origin, "pr"),
          PullRequests.expectNoLinkedThreadReads(origin),
        );
      },
    );
  });
});
