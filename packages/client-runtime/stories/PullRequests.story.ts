import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  PullRequestOperationError,
  type PullRequestActivity,
  type PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { SshConnectionProfile } from "../src/connection/catalog.ts";
import { pullRequestCommentKey } from "../src/state/pullRequests.ts";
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

const ROUTING_REF: PullRequestRef = {
  projectId: ProjectId.make("project-1"),
  host: "github.com",
  repository: "acme/web",
  number: 7,
};
const ROUTING_MERGE = { ...ROUTING_REF, action: "merge" as const };
const RUN_ACTION_LOST = new PullRequestOperationError({
  operation: "runAction",
  detail: "connection lost after dispatch",
});

const connectOrigin = (options: Parameters<typeof PullRequests.setupHost>[1] = {}) => [
  PullRequests.setupHost(ORIGIN_HOST, options),
  Story.Client.registerBearer(ORIGIN_HOST),
  Story.Client.awaitConnected(ORIGIN_HOST),
];

const connectRoutingPair = (
  originOptions: Parameters<typeof PullRequests.setupHost>[1] = {},
  localOptions: Parameters<typeof PullRequests.setupHost>[1] = {},
) => [
  PullRequests.setupHost(ORIGIN_HOST, {
    traceLabel: "origin",
    role: "origin",
    summary: makeSummary({ number: 7 }),
    ...originOptions,
  }),
  PullRequests.setupHost(LOCAL_HOST, {
    traceLabel: "local",
    role: "alternate",
    failSummary: RUN_ACTION_LOST,
    ...localOptions,
  }),
  Story.Client.registerBearer(ORIGIN_HOST),
  Story.Client.registerBearer(LOCAL_HOST),
  Story.Client.awaitConnected(ORIGIN_HOST),
  Story.Client.awaitConnected(LOCAL_HOST),
  PullRequests.setPermission(ORIGIN_HOST, "read-write"),
  PullRequests.setPermission(LOCAL_HOST, "read-write"),
];

describe("Spec: Pull Requests Routing, Mutations, Optimistic State, Persistence, and Scoped Refreshes", () => {
  describe("cross-environment routing, permissions, and SSH profile verification", () => {
    it.effect(
      "skips identity probes when alone and prefers a matching local alternate with origin invalidation",
      () =>
        Story.make({
          name: "pr-routing-local-preference",
          hosts: [ORIGIN_HOST, LOCAL_HOST],
        })(
          PullRequests.setupHost(ORIGIN_HOST, {
            traceLabel: "origin",
            role: "origin",
            summary: makeSummary({ number: 7 }),
          }),
          PullRequests.setupHost(LOCAL_HOST, {
            traceLabel: "local",
            role: "alternate",
            failSummary: RUN_ACTION_LOST,
          }),

          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          PullRequests.setPermission(ORIGIN_HOST, "read-write"),
          PullRequests.openClient(),
          PullRequests.route(ORIGIN_HOST, "runAction", ROUTING_MERGE),
          PullRequests.expectTrace({ nonInvalidationCalls: ["origin:mutation"] }),

          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(LOCAL_HOST),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          PullRequests.resetTraces(),
          PullRequests.route(ORIGIN_HOST, "runAction", ROUTING_MERGE),
          PullRequests.expectTrace({
            localIdentityInputs: [{ host: "github.com", repository: ROUTING_REF.repository }],
            mutationCalls: ["local:mutation"],
            includesCall: "origin:invalidate",
            mutationInputs: [{ ...ROUTING_MERGE, expectedAccountId: "123" }],
          }),
        ),
    );

    it.effect("falls back to origin on account mismatch or unsupported routing protocol", () =>
      Story.make({
        name: "pr-routing-fallbacks",
        hosts: [ORIGIN_HOST, LOCAL_HOST],
      })(
        ...connectRoutingPair(),
        PullRequests.openClient(),

        PullRequests.configureHost(LOCAL_HOST, { routingIdentity: { accountId: "456" } }),
        PullRequests.route(ORIGIN_HOST, "runAction", ROUTING_MERGE),
        PullRequests.expectTrace({ mutationCalls: ["origin:mutation"] }),
        PullRequests.configureHost(LOCAL_HOST, { routingIdentity: { accountId: "123" } }),

        ...(["oldOrigin", "oldAlternate"] as const).flatMap((mode) => [
          PullRequests.resetTraces(),
          PullRequests.configureHost(ORIGIN_HOST, { unsupportedRouting: mode === "oldOrigin" }),
          PullRequests.configureHost(LOCAL_HOST, { unsupportedRouting: mode === "oldAlternate" }),
          PullRequests.route(ORIGIN_HOST, "runAction", ROUTING_MERGE),
          PullRequests.expectTrace({ mutationCalls: ["origin:mutation"] }),
        ]),
      ),
    );

    it.effect("never retries ambiguous local alternate mutation failures on origin", () =>
      Story.make({
        name: "pr-routing-no-ambiguous-retry",
        hosts: [ORIGIN_HOST, LOCAL_HOST],
      })(
        ...connectRoutingPair({}, { failMutation: RUN_ACTION_LOST }),
        PullRequests.openClient(),
        PullRequests.route(ORIGIN_HOST, "runAction", ROUTING_MERGE, { allowFailure: true }),
        PullRequests.expectLastResult({ failureEqual: RUN_ACTION_LOST }),
        PullRequests.expectTrace({ mutationCalls: ["local:mutation"] }),
      ),
    );

    it.effect("returns mutation success when origin invalidation stalls past timeout", () =>
      Story.make({
        name: "pr-routing-stalled-invalidation",
        hosts: [ORIGIN_HOST, LOCAL_HOST],
      })(
        ...connectRoutingPair({ gate: "invalidation" }),
        PullRequests.openClient(),
        PullRequests.route(ORIGIN_HOST, "runAction", ROUTING_MERGE, { fork: "stalled" }),
        PullRequests.awaitHostGate(ORIGIN_HOST, "invalidation"),
        Story.advance("1 second"),
        PullRequests.joinFork("stalled"),
        PullRequests.expectLastResult("success"),
        PullRequests.expectTrace({
          mutationCalls: ["local:mutation"],
          includesCall: "origin:invalidate",
        }),
      ),
    );

    it.effect(
      "falls back to origin when alternate permission is revoked or disabled mid-probe",
      () =>
        Story.make({
          name: "pr-routing-mid-probe-revocation",
          hosts: [ORIGIN_HOST, LOCAL_HOST],
        })(
          ...connectRoutingPair(),
          PullRequests.openClient(),

          ...(["revoke", "disable"] as const).flatMap((action) => [
            PullRequests.resetTraces(),
            PullRequests.configureHost(LOCAL_HOST, { gate: "routingIdentity" }),
            PullRequests.route(ORIGIN_HOST, "runAction", ROUTING_MERGE, { fork: "mid-probe" }),
            PullRequests.awaitHostGate(LOCAL_HOST, "probe"),
            action === "revoke"
              ? PullRequests.setPermission(LOCAL_HOST, "off")
              : Story.Client.setEnabled(LOCAL_HOST, false),
            PullRequests.releaseHostGate(LOCAL_HOST, "probe"),
            PullRequests.joinFork("mid-probe"),
            PullRequests.expectLastResult("success"),
            PullRequests.expectTrace({ mutationCalls: ["origin:mutation"] }),
            PullRequests.configureHost(LOCAL_HOST, { gate: null }),
            action === "revoke" && PullRequests.setPermission(LOCAL_HOST, "read-write"),
          ]),
        ),
    );

    it.effect("denies routed writes when only origin holds source-control:write scope", () =>
      Story.make({
        name: "pr-routing-scope-denial",
        hosts: [ORIGIN_HOST, LOCAL_HOST],
      })(
        ...connectRoutingPair(),
        Story.Host.configure(LOCAL_HOST, "revoke granted scopes", (host) =>
          host.setGrantedScopes([]),
        ),
        PullRequests.openClient(),
        PullRequests.route(ORIGIN_HOST, "runAction", ROUTING_MERGE, { allowFailure: true }),
        PullRequests.expectLastResult({ failureTag: "EnvironmentAuthorizationError" }),
        PullRequests.expectTrace({
          mutationCalls: [],
          hostReceivedAuthSession: LOCAL_HOST,
        }),
      ),
    );

    it.effect(
      "keeps local origin reads and writes local and preserves routeIdentity rejections",
      () => {
        const routeIdentityFailure = new PullRequestOperationError({
          operation: "routeIdentity",
          detail: "connection lost after dispatch",
        });

        return Story.make({
          name: "pr-routing-local-origin-fast-path",
          hosts: [LOCAL_ORIGIN_HOST, LOCAL_HOST],
        })(
          PullRequests.setupHost(LOCAL_ORIGIN_HOST, {
            traceLabel: "localOrigin",
            role: "origin",
            summary: makeSummary({ number: 7 }),
          }),
          PullRequests.setupHost(LOCAL_HOST, {
            traceLabel: "local",
            role: "alternate",
            failSummary: RUN_ACTION_LOST,
          }),
          Story.Client.registerBearer(LOCAL_ORIGIN_HOST),
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(LOCAL_ORIGIN_HOST),
          Story.Client.awaitConnected(LOCAL_HOST),
          PullRequests.setPermission(LOCAL_ORIGIN_HOST, "read-write"),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          PullRequests.openClient(),

          // Fast local source read skips alternate identities with allowStale=false.
          PullRequests.route(LOCAL_ORIGIN_HOST, "summary", ROUTING_REF),
          PullRequests.expectLastResult({ successMatch: { number: 7 } }),
          PullRequests.expectTrace({
            summaryAllowStale: [false],
            calls: ["localOrigin:read"],
          }),

          // Local origin stays ahead of another local environment for writes.
          PullRequests.resetTraces(),
          PullRequests.route(LOCAL_ORIGIN_HOST, "runAction", ROUTING_MERGE),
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
          PullRequests.route(LOCAL_ORIGIN_HOST, "runAction", ROUTING_MERGE, { allowFailure: true }),
          PullRequests.expectLastResult({ failureEqual: routeIdentityFailure }),
          PullRequests.expectTrace({
            mutationCalls: ["localOrigin:mutation"],
            mutationInputs: [{ ...ROUTING_MERGE, expectedAccountId: "123" }],
          }),
        );
      },
    );

    it.effect(
      "blocks cross-environment routing on permission, disable, and unsupported gates",
      () => {
        const unsupported = Story.Host.define("unsupported-environment", {
          label: "Unsupported",
          httpBaseUrl: "http://localhost:3775",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
        });
        const failure = new PullRequestOperationError({
          operation: "summary",
          detail: "source failed",
        });
        const ref: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "private/repo",
          number: 7,
        };

        const checkSourceOnly = (router: string, readAlso: boolean) => [
          PullRequests.resetTraces(),
          readAlso &&
            PullRequests.route(ORIGIN_HOST, "summary", ref, { router, allowFailure: true }),
          readAlso && PullRequests.expectLastResult("failure"),
          PullRequests.route(ORIGIN_HOST, "runAction", { ...ref, action: "merge" }, { router }),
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
          PullRequests.expectHostStats(unsupported, { unsupportedReason: true }),
          PullRequests.openClient(),

          ...checkSourceOnly("gate-default", true),

          PullRequests.setPermission(ORIGIN_HOST, "off"),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          ...checkSourceOnly("gate-origin-off", true),

          PullRequests.setPermission(ORIGIN_HOST, "read-write"),
          PullRequests.setPermission(LOCAL_HOST, "off"),
          ...checkSourceOnly("gate-dest-off", true),

          PullRequests.setPermission(ORIGIN_HOST, "read"),
          PullRequests.setPermission(LOCAL_HOST, "read"),
          ...checkSourceOnly("gate-read-only", false),

          PullRequests.setPermission(ORIGIN_HOST, "read-write"),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          PullRequests.setPermission(unsupported, "read-write"),
          Story.Client.setEnabled(LOCAL_HOST, false),
          ...checkSourceOnly("gate-disabled-and-unsupported", true),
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
            PullRequests.configureHost(sshHost, { symmetricOrigin: originHost.environmentId }),
            PullRequests.configureHost(bearerHost, { symmetricOrigin: originHost.environmentId }),
            ...(["matching", "changed", "missing", "unavailable", "failed"] as const).flatMap(
              (stored) => [
                PullRequests.configureSshProfile(sshProfile, stored),
                PullRequests.resetTraces(),
                PullRequests.route(originHost, "runAction", mergeInput, {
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
        ...connectRoutingPair({ summary }, { failSummary: null, summary }),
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
            PullRequests.configureHost(ORIGIN_HOST, {
              gate: probe === "origin" ? "routing" : null,
            }),
            PullRequests.configureHost(LOCAL_HOST, {
              gate: probe === "alternate" ? "routingIdentity" : null,
            }),
            PullRequests.route(ORIGIN_HOST, "summary", summaryRef, { fork: "first" }),
            PullRequests.awaitHostGate(gatedHost, "probe"),
            PullRequests.route(ORIGIN_HOST, "summary", summaryRef, { fork: "waiter" }),
            probe === "alternate" && PullRequests.awaitHostGate(ORIGIN_HOST, "secondOriginProbe"),
            Story.settle(8),
            PullRequests.interruptFork(cancelled),
            PullRequests.releaseHostGate(gatedHost, "probe"),
            PullRequests.joinFork(survivor),
            PullRequests.expectLastResult({ successMatch: { number: 7 } }),
            PullRequests.expectTrace({ probeCount: cancelled === "first" ? 2 : 1 }),

            // Follow-up read triggers one fresh probe after prior shared probe completed.
            PullRequests.route(ORIGIN_HOST, "summary", summaryRef),
            PullRequests.expectLastResult({ successMatch: { number: 7 } }),
            PullRequests.expectTrace({ probeCount: cancelled === "first" ? 3 : 2 }),
          ];
        }),
      );
    });

    it.effect(
      "preserves origin workspace metadata on routed detail reads and reports draft state",
      () => {
        const reference: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: 7,
        };

        return Story.make({
          name: "pr-routed-detail-metadata-and-draft-report",
          hosts: [ORIGIN_HOST, LOCAL_HOST],
        })(
          ...connectRoutingPair(
            {
              routingResult: {
                accountId: "123",
                projectTitle: "source project",
                workspaceRoot: "/srv/source/repo",
              },
              hold: "detail",
            },
            {
              failSummary: null,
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
            },
          ),
          PullRequests.openClient(),
          PullRequests.route(ORIGIN_HOST, "detail", reference),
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
          PullRequests.expectHostStats(ORIGIN_HOST, {
            reportedState: { reference, state: "closed", isDraft: true },
          }),
        );
      },
    );

    it.effect(
      "refreshes origin identity before writes and fans out invalidations across routers",
      () => {
        const reference: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: 7,
        };
        const hostedReference = { ...reference, host: "github.com", allowStale: false };

        return Story.make({
          name: "pr-routed-identity-refresh-and-invalidation",
          hosts: [ORIGIN_HOST, LOCAL_HOST],
        })(
          ...connectRoutingPair(
            { routingResult: { accountId: "123" }, hold: "summary" },
            {
              failSummary: null,
              routingIdentity: { accountId: "123" },
              summary: makeSummary({ number: 7 }),
            },
          ),
          PullRequests.openClient(),

          PullRequests.route(ORIGIN_HOST, "summary", reference, { router: "shared" }),
          PullRequests.configureHost(ORIGIN_HOST, { routingResult: { accountId: "456" } }),
          PullRequests.route(
            ORIGIN_HOST,
            "runAction",
            { ...reference, action: "merge" },
            { router: "shared" },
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
          PullRequests.route(ORIGIN_HOST, "invalidate", { reference }, { router: "refresh" }),
          PullRequests.expectTrace({
            invalidationsContaining: [
              { environment: "local", input: { reference: hostedReference } },
            ],
          }),
          PullRequests.resetTraces(),
          PullRequests.route(ORIGIN_HOST, "invalidate", {}, { router: "refresh" }),
          PullRequests.expectTrace({
            invalidationsContaining: [{ environment: "local", input: {} }],
          }),
        );
      },
    );

    it.effect(
      "skips 30s timeout and strict allowStale when no alternate is connected or routing is provider-unsupported",
      () => {
        const adoRef: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          host: "dev.azure.com",
          repository: "org/project/_git/repo",
          number: 7,
        };
        const adoDetail = makeDetail({
          projectId: adoRef.projectId,
          repository: adoRef.repository,
          number: 7,
          title: "ADO PR",
        });

        return Story.make({
          name: "pr-routing-provider-unsupported-and-disconnected",
          hosts: [LOCAL_ORIGIN_HOST, ORIGIN_HOST, LOCAL_HOST],
        })(
          PullRequests.setupHost(LOCAL_ORIGIN_HOST, {
            traceLabel: "localOrigin",
            role: "origin",
            providerUnsupportedRouting: true,
            summary: makeSummary({ number: 7 }),
            detail: adoDetail,
          }),
          PullRequests.setupHost(ORIGIN_HOST, {
            traceLabel: "remoteOrigin",
            role: "origin",
            providerUnsupportedRouting: true,
            summary: makeSummary({ number: 7 }),
            detail: adoDetail,
          }),
          PullRequests.setupHost(LOCAL_HOST, {
            traceLabel: "local",
            role: "alternate",
            failSummary: RUN_ACTION_LOST,
          }),
          Story.Client.registerBearer(LOCAL_ORIGIN_HOST),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(LOCAL_ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          PullRequests.setPermission(LOCAL_ORIGIN_HOST, "read-write"),
          PullRequests.setPermission(ORIGIN_HOST, "read-write"),
          PullRequests.setPermission(LOCAL_HOST, "read-write"),
          PullRequests.openClient(),

          // Disconnected alternate: local origin skips strict allowStale and routing probes.
          Story.Client.setEnabled(ORIGIN_HOST, false),
          Story.Client.awaitConnected(LOCAL_HOST),
          Story.Host.configure(LOCAL_HOST, "hold sockets closed during disconnect", (h) => {
            h.endpointBehavior(h.httpBaseUrl).failSocketOpen = true;
          }),
          Story.Host.dropSockets(LOCAL_HOST),
          Story.Client.awaitPhase(LOCAL_HOST, "backoff"),
          PullRequests.route(LOCAL_ORIGIN_HOST, "summary", adoRef),
          PullRequests.expectLastResult({ successMatch: { number: 7 } }),
          PullRequests.expectTrace({
            summaryAllowStale: [undefined],
            calls: ["localOrigin:read"],
          }),

          // Connected alternate + provider-unsupported on local origin:
          // 1st slow detail (>30s) discovers provider-unsupported and completes on origin without failing.
          Story.Host.configure(LOCAL_HOST, "allow sockets open", (h) => {
            h.endpointBehavior(h.httpBaseUrl).failSocketOpen = false;
          }),
          Story.Client.retryNow(LOCAL_HOST),
          Story.Client.awaitConnected(LOCAL_HOST, { minGeneration: 2 }),
          PullRequests.resetTraces(),
          PullRequests.configureHost(LOCAL_ORIGIN_HOST, { gateDetailOnRead: 1 }),
          PullRequests.route(
            LOCAL_ORIGIN_HOST,
            "detail",
            { ...adoRef, allowStale: false },
            { fork: "slow1" },
          ),
          PullRequests.awaitHostGate(LOCAL_ORIGIN_HOST, "detail"),
          Story.advance("30 seconds"),
          PullRequests.joinFork("slow1"),
          PullRequests.expectLastResult({ successMatch: { number: 7, title: "ADO PR" } }),
          PullRequests.expectTrace({
            identityCountFor: ["localOrigin", 1],
            alternateContacted: 0,
          }),

          // 2nd slow detail (>35s) remembers provider-unsupported: no 30s timeout and no routing probe.
          PullRequests.configureHost(LOCAL_ORIGIN_HOST, { gateDetailOnRead: 3 }),
          PullRequests.route(
            LOCAL_ORIGIN_HOST,
            "detail",
            { ...adoRef, allowStale: false },
            { fork: "slow2" },
          ),
          PullRequests.awaitHostGate(LOCAL_ORIGIN_HOST, "detail"),
          Story.advance("35 seconds"),
          PullRequests.releaseHostGate(LOCAL_ORIGIN_HOST, "detail"),
          PullRequests.joinFork("slow2"),
          PullRequests.expectLastResult({ successMatch: { number: 7, title: "ADO PR" } }),
          PullRequests.expectTrace({
            identityCountFor: ["localOrigin", 1],
            alternateContacted: 0,
          }),

          // Remote origin + provider-unsupported: 1st summary probes once and keeps allowStale undefined;
          // 2nd summary skips the routing probe entirely.
          Story.Client.setEnabled(ORIGIN_HOST, true),
          Story.Client.awaitConnected(ORIGIN_HOST),
          PullRequests.resetTraces(),
          PullRequests.route(ORIGIN_HOST, "summary", adoRef),
          PullRequests.expectLastResult({ successMatch: { number: 7 } }),
          PullRequests.expectTrace({
            identityCountFor: ["remoteOrigin", 1],
            summaryAllowStale: [undefined],
          }),
          PullRequests.route(ORIGIN_HOST, "summary", adoRef),
          PullRequests.expectLastResult({ successMatch: { number: 7 } }),
          PullRequests.expectTrace({
            identityCountFor: ["remoteOrigin", 1],
            summaryAllowStale: [undefined, undefined],
          }),
        );
      },
    );
  });

  describe("quick merge safety, head pinning, action replies, and optimistic rollback", () => {
    it.effect("rejects unsafe quick merges without blocking subsequent actions on the lane", () => {
      const ref: PullRequestRef = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/web",
        number: 1,
      };
      const baseCapabilities = makeDetail().capabilities;
      const baseViewerPermissions = makeDetail().viewerPermissions;

      return Story.make({
        name: "pr-quick-merge-unsafe-guards",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({ traceLabel: "origin" }),
        PullRequests.openClient(),

        ...(["closed", "draft", "permission", "stack", "method"] as const).flatMap((reason) => [
          PullRequests.resetTraces(),
          PullRequests.configureHost(ORIGIN_HOST, {
            detail: makeDetail({
              state: reason === "closed" ? "closed" : "open",
              isDraft: reason === "draft",
              capabilities: { ...baseCapabilities, actions: ["merge"], stackActions: true },
              viewerPermissions: {
                ...baseViewerPermissions,
                actions: reason === "permission" ? [] : ["merge"],
              },
            }),
            stack: reason === "stack" ? makeStack() : null,
          }),
          PullRequests.mutate(
            ORIGIN_HOST,
            "runAction",
            {
              ...ref,
              action: "merge",
              resolveMergeMethod: () => {
                if (reason === "method") throw new Error("No merge method is available.");
                return "squash";
              },
            },
            { fork: "merge", startImmediately: true },
          ),
          PullRequests.mutate(
            ORIGIN_HOST,
            "runAction",
            { ...ref, action: "close" },
            { fork: "close", startImmediately: true },
          ),
          PullRequests.joinFork(["merge", "close"]),
          PullRequests.expectLastResult({ forkOutcomes: ["Failure", "Success"] }),
          PullRequests.expectTrace({ actionNames: ["close"] }),
        ]),
      );
    });

    it.effect("pins judged headSha on safe quick merges unless caller supplies one", () => {
      const ref: PullRequestRef = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/web",
        number: 1,
      };
      const baseCapabilities = makeDetail().capabilities;
      const baseViewerPermissions = makeDetail().viewerPermissions;

      return Story.make({
        name: "pr-quick-merge-head-pinning",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          traceLabel: "origin",
          detail: makeDetail({
            state: "open",
            isDraft: false,
            headSha: "checked-head",
            capabilities: { ...baseCapabilities, actions: ["merge"], stackActions: false },
            viewerPermissions: { ...baseViewerPermissions, actions: ["merge"] },
          }),
          stack: null,
        }),
        PullRequests.openClient(),
        PullRequests.mutate(ORIGIN_HOST, "runAction", {
          ...ref,
          action: "merge",
          resolveMergeMethod: () => "squash",
        }),
        PullRequests.mutate(ORIGIN_HOST, "runAction", {
          ...ref,
          action: "merge",
          resolveMergeMethod: () => "squash",
          expectedHeadSha: "shown-head",
        }),
        PullRequests.expectTrace({ pinnedHeadShas: ["checked-head", "shown-head"] }),
      );
    });

    it.effect("propagates detail mergeability to open lists only while branches still match", () =>
      Story.make({
        name: "pr-detail-mergeability-propagation",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          refreshStream: "silent",
          detail: makeDetail({ mergeability: "conflicting", observedAt: 300 }),
          listRow: makeListEntry({ observedAt: 100 }),
        }),
        PullRequests.openClient(),
        PullRequests.mount(ORIGIN_HOST, [
          { kind: "list", as: "list", input: { state: "open" } },
          { kind: "detail", as: "detail", input: ACTION_REFERENCE },
        ]),
        PullRequests.expectEntries("list", [{ mergeability: "conflicting" }]),
        PullRequests.configureHost(ORIGIN_HOST, {
          patchDetail: { baseBranch: "release", mergeability: "mergeable", observedAt: 400 },
        }),
        PullRequests.refreshAtom("detail", { execute: true }),
        PullRequests.expectEntries("list", [{ mergeability: "conflicting" }]),
      ),
    );

    it.effect(
      "patches mounted readers, lists, and query cache from action replies and refetches unmatched lists",
      () => {
        const target = { environmentId: ORIGIN_HOST.environmentId, input: ACTION_REFERENCE };

        return Story.make({
          name: "pr-action-reply-patching",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "silent",
            detail: makeDetail({ state: "open", isDraft: true, observedAt: 100 }),
            preview: makePreview({ state: "open", isDraft: true, observedAt: 100 }),
            summary: makeSummary({ state: "open", isDraft: true, observedAt: 100 }),
            listRow: makeListEntry({ state: "open", isDraft: true, observedAt: 100 }),
            listEmptyForMerged: true,
            runActionReply: "summary-reply",
            actionReply: ACTION_REPLY,
          }),
          PullRequests.openClient({ clearCache: true }),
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
          PullRequests.resetTraces(),
          PullRequests.mutate(ORIGIN_HOST, "runAction", { ...ACTION_REFERENCE, action: "merge" }),
          PullRequests.expectLastResult({ successEqual: ACTION_REPLY }),
          PullRequests.expectAtom(["detail", "preview", "summary"], {
            state: "merged",
            isDraft: false,
            title: "Ship it",
          }),
          PullRequests.expectEntries("all", [{ state: "merged", isDraft: false, observedAt: 100 }]),
          PullRequests.expectEntries("openDrafts", []),
          PullRequests.expectEntries("literal", [{ state: "merged", isDraft: false }]),
          PullRequests.expectClientState({
            actionReplies: [{ target, reply: ACTION_REPLY }],
            listAnswersContain: { state: "merged" },
            queryCacheEntry: {
              host: ORIGIN_HOST,
              keyPrefix: "environment-data:pull-requests:linked-summary",
              input: ACTION_REFERENCE,
              match: { state: "merged" },
            },
          }),
          PullRequests.awaitAtom("merged", "resultSuspend"),
          PullRequests.expectHostStats(ORIGIN_HOST, { readLog: ["list:merged"] }),
        );
      },
    );

    it.effect("keeps action reply state when a pre-mutation detail refresh settles late", () =>
      Story.make({
        name: "pr-stale-pre-mutation-refresh-guard",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          refreshStream: "silent",
          detail: makeDetail({ state: "open", isDraft: false, observedAt: 100 }),
          gateDetailOnRead: 2,
          runActionReply: "summary-reply",
          actionReply: ACTION_REPLY,
        }),
        PullRequests.openClient({ clearCache: true }),
        PullRequests.mount(
          ORIGIN_HOST,
          [{ kind: "detail", as: "detail", input: ACTION_REFERENCE }],
          { load: "getResultSuspend" },
        ),
        PullRequests.refreshAtom("detail"),
        PullRequests.awaitHostGate(ORIGIN_HOST, "detail"),
        PullRequests.mutate(ORIGIN_HOST, "runAction", { ...ACTION_REFERENCE, action: "merge" }),
        PullRequests.releaseHostGate(ORIGIN_HOST, "detail"),
        PullRequests.awaitAtom("detail", "resultSuspend"),
        PullRequests.expectAtom("detail", { state: "merged" }),
      ),
    );

    it.effect(
      "applies optimistic transitions for close, reopen, ready, draft, and auto-merge actions",
      () => {
        const actionCases = [
          ["close", { state: "closed" as const }, "open" as const],
          ["reopen", { state: "open" as const }, "closed" as const],
          ["ready", { isDraft: false }, "open" as const],
          ["draft", { isDraft: true }, "open" as const],
          ["enable-auto-merge", { autoMergeEnabled: true }, "open" as const],
          ["disable-auto-merge", { autoMergeEnabled: false }, "open" as const],
        ] as const;

        return Story.make({
          name: "pr-optimistic-action-transitions",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "silent",
            incrementObservedAtOnRead: true,
            gate: "mutations",
            runActionReply: "summary-reply",
          }),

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
                gate: "mutations",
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
              PullRequests.resetTraces(),
              PullRequests.mutate(
                ORIGIN_HOST,
                "runAction",
                { ...ACTION_REFERENCE, action },
                { fork: "acting" },
              ),
              PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
              PullRequests.expectAtom(optimisticReaders, shown),
              PullRequests.expectEntries(
                "list",
                "state" in shown ? [] : "isDraft" in shown ? [shown] : { length: 1 },
              ),
              PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
              PullRequests.joinFork("acting"),
              action === "reopen" ? PullRequests.awaitAtom("detail", "settled") : Story.settle(4),
              PullRequests.expectAtom("detail", {
                ...shown,
                updatedAt: "2026-10-27T10:00:00Z",
              }),
              action === "disable-auto-merge" &&
                PullRequests.expectAtom(
                  "summary",
                  {},
                  { absentProperties: ["mergeQueue", "autoMergeMethod"] },
                ),
              PullRequests.expectHostStats(ORIGIN_HOST, {
                totalReads: action === "reopen" ? 1 : 0,
              }),
            ];
          }),
        );
      },
    );

    it.effect("rolls back refused close actions without persisting optimistic state", () =>
      Story.make({
        name: "pr-optimistic-close-rollback",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          refreshStream: "silent",
          incrementObservedAtOnRead: true,
          gate: "mutations",
          detail: makeDetail({ state: "open", isDraft: false, observedAt: 100 }),
          listRow: makeListEntry({ state: "open", isDraft: false, observedAt: 100 }),
          failMutation: new PullRequestOperationError({
            operation: "runAction",
            detail: "You cannot close this pull request.",
          }),
        }),
        PullRequests.openClient({ clearCache: true }),
        PullRequests.mount(ORIGIN_HOST, [
          { kind: "detail", as: "detail", input: ACTION_REFERENCE },
          { kind: "list", as: "list", input: { state: "open" } },
        ]),
        PullRequests.mutate(
          ORIGIN_HOST,
          "runAction",
          { ...ACTION_REFERENCE, action: "close" },
          { fork: "acting" },
        ),
        PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.expectAtom("detail", { state: "closed" }),
        PullRequests.expectClientState({
          heldHostAnswerEntries: {
            list: "list",
            host: ORIGIN_HOST,
            listInput: { state: "open" },
            reference: ACTION_REFERENCE,
            expected: [],
          },
        }),
        PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.joinFork("acting"),
        PullRequests.expectLastResult("failure"),
        PullRequests.expectAtom("detail", { state: "open" }),
        PullRequests.expectEntries("list", [{ state: "open" }]),
        PullRequests.expectClientState({
          heldHostAnswerEntries: {
            list: "list",
            host: ORIGIN_HOST,
            listInput: { state: "open" },
            reference: ACTION_REFERENCE,
            expected: [{ state: "open" }],
          },
          queryCacheExcludes: '"closed"',
        }),
      ),
    );

    it.effect("applies optimistic title edits across readers and rolls back on refusal", () =>
      Story.make({
        name: "pr-optimistic-title-edit",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          refreshStream: "silent",
          incrementObservedAtOnRead: true,
        }),

        ...(["refused", "accepted"] as const).flatMap((outcome) => {
          const expected = outcome === "refused" ? "Original" : "Edited";
          return [
            PullRequests.resetTraces(),
            PullRequests.configureHost(ORIGIN_HOST, {
              gate: "mutations",
              failMutation:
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
            PullRequests.mutate(
              ORIGIN_HOST,
              "update",
              { ...ACTION_REFERENCE, title: "Edited" },
              { fork: "editing" },
            ),
            PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
            PullRequests.expectAtom(["detail", "preview"], { title: "Edited" }),
            PullRequests.expectEntries("list", [{ title: "Edited" }]),
            PullRequests.expectClientState({
              summaryPendingEditTitle: {
                host: ORIGIN_HOST,
                reference: ACTION_REFERENCE,
                expected: "Edited",
              },
            }),
            PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
            PullRequests.joinFork("editing"),
            PullRequests.expectAtom(["detail", "preview"], { title: expected }),
            PullRequests.expectEntries("list", [{ title: expected }]),
            PullRequests.expectClientState({
              summaryPendingEditTitle: {
                host: ORIGIN_HOST,
                reference: ACTION_REFERENCE,
                expected,
              },
              observedTitle: expected,
              heldEntries: [{ title: expected }],
            }),
            PullRequests.expectEntries("retained", [{ title: expected }]),
            PullRequests.expectHostStats(ORIGIN_HOST, { totalReads: 3 }),
          ];
        }),
      ),
    );

    it.effect(
      "applies optimistic label edits on detail, candidates, and retained rows and rolls back on refusal",
      () => {
        const existingLabel = { name: "existing", color: "111111" };
        const addedLabel = { name: "new", color: "abcdef" };

        return Story.make({
          name: "pr-optimistic-label-edit",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "silent",
            incrementObservedAtOnRead: true,
            labelCandidates: {
              candidates: [
                { ...existingLabel, description: null, isApplied: true },
                { ...addedLabel, description: null, isApplied: false },
              ],
              truncated: false,
            },
          }),

          ...(["refused", "accepted"] as const).flatMap((outcome) => {
            const expectedLabels =
              outcome === "refused" ? [existingLabel] : [existingLabel, addedLabel];
            return [
              PullRequests.configureHost(ORIGIN_HOST, {
                gate: "mutations",
                failMutation:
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
              PullRequests.mutate(
                ORIGIN_HOST,
                "setLabels",
                { ...ACTION_REFERENCE, labels: ["new"], applied: true },
                { fork: "labelling" },
              ),
              PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
              PullRequests.expectAtom("detail", { labels: [existingLabel, addedLabel] }),
              PullRequests.expectAtom("candidates", {
                candidates: [{ isApplied: true }, { isApplied: true }],
              }),
              PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
              PullRequests.joinFork("labelling"),
              PullRequests.expectLastResult(outcome === "refused" ? "failure" : "success"),
              outcome === "refused" && PullRequests.awaitAtom("candidates", "settled"),
              PullRequests.expectClientState({ heldEntries: [{ labels: expectedLabels }] }),
              PullRequests.expectEntries("retained", [{ labels: expectedLabels }]),
              PullRequests.expectAtom("detail", { labels: expectedLabels }),
              PullRequests.expectAtom("candidates", {
                candidates: [{ isApplied: true }, { isApplied: outcome !== "refused" }],
              }),
            ];
          }),
        );
      },
    );

    it.effect("shows resolved threads and review requests until the host's own answer", () => {
      const thread = {
        id: "thread-1",
        path: "src/app.ts",
        line: 1,
        side: "right" as const,
        isResolved: false,
        isOutdated: false,
        comments: [],
      };
      const maria = { login: "maria", name: null, avatarUrl: null };
      const candidate = { ...maria, id: "maria", kind: "user" as const, isRequested: false };
      const resolve = { ...ACTION_REFERENCE, threadId: thread.id, resolved: true };
      const request = { ...ACTION_REFERENCE, reviewers: [candidate], requested: true };
      const typed = { id: "Maria", kind: "user" as const };
      const newcomer = { login: "sam@example.com", name: null, avatarUrl: null };
      const known = { ...newcomer, name: "Sam" };
      const requestTyped = {
        ...ACTION_REFERENCE,
        reviewers: [{ id: newcomer.login, kind: "user" as const }],
        requested: true,
      };
      const removeTyped = { ...ACTION_REFERENCE, reviewers: [typed], requested: false };
      const readers = ["detail", "activity"];

      return Story.make({ name: "pr-optimistic-thread-reviewer", hosts: [ORIGIN_HOST] })(
        ...connectOrigin({
          refreshStream: "hub",
          gate: "mutations",
          failMutation: new PullRequestOperationError({ operation: "write", detail: "Refused." }),
          detail: makeDetail({ unresolvedThreadsBlockMerge: true }),
          reviewThreads: [thread],
          reviewers: [],
          reviewerCandidates: { candidates: [], truncated: true },
        }),
        PullRequests.openClient(),
        PullRequests.mount(ORIGIN_HOST, [
          { kind: "detail", as: "detail", input: { ...ACTION_REFERENCE, allowStale: false } },
          { kind: "activity", as: "activity", input: ACTION_REFERENCE },
          { kind: "reviewerCandidates", as: "candidates", input: ACTION_REFERENCE },
        ]),
        PullRequests.awaitStreamSubscription(ORIGIN_HOST, "refresh"),
        PullRequests.mutate(ORIGIN_HOST, "setThreadResolution", resolve, { fork: "resolving" }),
        PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.mutate(ORIGIN_HOST, "requestReviewers", request, {
          fork: "requesting",
          startImmediately: true,
        }),
        PullRequests.expectAtom(readers, { reviewers: [maria] }),
        PullRequests.expectAtom("activity", { reviewThreads: [{ isResolved: true }] }),
        PullRequests.expectAtom("detail", { unresolvedThreadsBlockMerge: true }),
        PullRequests.expectAtom("candidates", { candidates: [{ isRequested: true }] }),
        PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.joinFork(["resolving", "requesting"]),
        PullRequests.expectAtom(readers, { reviewers: [] }),
        PullRequests.expectAtom("activity", { reviewThreads: [{ isResolved: false }] }),
        PullRequests.expectAtom("candidates", { candidates: [] }),

        PullRequests.configureHost(ORIGIN_HOST, { gate: "mutations", failMutation: null }),
        PullRequests.mutate(ORIGIN_HOST, "requestReviewers", request, { fork: "requesting" }),
        PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.publishRefresh(ORIGIN_HOST, 1, 1, readers),
        PullRequests.expectAtom(readers, { reviewers: [maria] }),
        PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.joinFork("requesting"),
        PullRequests.expectAtom(readers, { reviewers: [maria] }),
        PullRequests.expectAtom("candidates", { candidates: [{ isRequested: true }] }),
        ...[...readers, "candidates"].map((name) => PullRequests.awaitAtom(name, "settled")),
        PullRequests.expectAtom(readers, { reviewers: [] }),
        PullRequests.expectAtom("candidates", { candidates: [] }),
        PullRequests.mutate(ORIGIN_HOST, "setThreadResolution", resolve),
        PullRequests.expectAtom("activity", { reviewThreads: [{ isResolved: true }] }),
        PullRequests.expectHostStats(ORIGIN_HOST, {
          detail: 3,
          activity: 3,
          reviewerCandidates: 2,
        }),

        PullRequests.configureHost(ORIGIN_HOST, {
          detail: makeDetail({ reviewers: [maria] }),
          reviewers: [maria],
        }),
        PullRequests.publishRefresh(ORIGIN_HOST, 2, 2, readers),
        ...readers.map((name) => PullRequests.awaitAtom(name, "settled")),
        PullRequests.expectAtom(readers, { reviewers: [maria] }),
        PullRequests.configureHost(ORIGIN_HOST, {
          gate: "mutations",
          detail: makeDetail(),
          reviewers: [],
        }),
        PullRequests.mutate(ORIGIN_HOST, "requestReviewers", removeTyped, { fork: "removing" }),
        PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.expectAtom(readers, { reviewers: [] }),
        PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.joinFork("removing"),
        PullRequests.expectAtom(readers, { reviewers: [] }),
        ...readers.map((name) => PullRequests.awaitAtom(name, "settled")),

        PullRequests.configureHost(ORIGIN_HOST, {
          gate: "mutations",
          detail: makeDetail({ reviewers: [known] }),
          reviewers: [known],
        }),
        PullRequests.mutate(ORIGIN_HOST, "requestReviewers", requestTyped, { fork: "adding" }),
        PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.expectAtom(readers, { reviewers: [newcomer] }),
        PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.joinFork("adding"),
        PullRequests.expectAtom(readers, { reviewers: [newcomer] }),
        ...readers.map((name) => PullRequests.awaitAtom(name, "settled")),
        PullRequests.expectAtom(readers, { reviewers: [known] }),
      );
    });

    it.effect("shows a comment and a reply once, from the click until the host's copy", () => {
      const listed = (id: string, body: string) => ({
        id,
        body,
        author: { login: "maria", name: null, avatarUrl: null },
        kind: "issue-comment" as const,
        createdAt: "2026-10-27T10:00:00Z",
        url: null,
        path: null,
        reviewState: null,
      });
      const thread = {
        id: "whole",
        path: "src/app.ts",
        line: 1,
        side: "right" as const,
        isResolved: false,
        isOutdated: false,
        comments: [listed("c1", "Earlier")],
        commentCount: 1,
      };
      const cut = { ...thread, id: "cut", nextCommentsCursor: "2" };
      const diffNote = (id: string, body: string) => ({
        ...listed(id, body),
        kind: "review-comment" as const,
      });
      const talk = [listed("t1", "Shipit"), listed("t2", "Ship it")];
      const input = { ...ACTION_REFERENCE, body: "Ship it" };
      const refused = new PullRequestOperationError({ operation: "write", detail: "Refused." });
      const comment = PullRequests.mutate(ORIGIN_HOST, "comment", input, { fork: "send" });
      const paged = [listed("c1", "Earlier"), listed("c11", "Ship it")];
      const showsPaged = (loaded: typeof paged, ...comments: Array<Record<string, unknown>>) =>
        PullRequests.expectPagedThread(ORIGIN_HOST, ACTION_REFERENCE, "cut", loaded, comments);
      const reply = (threadId: string, loadedComments?: typeof paged) => {
        const target = { ...input, threadId, loadedComments };
        return PullRequests.mutate(ORIGIN_HOST, "replyToThread", target, { fork: "send" });
      };
      const showsReplies = (...replies: ReadonlyArray<Record<string, unknown>>) => {
        const whole = { comments: [{ id: "c1" }, ...replies], commentCount: 1 + replies.length };
        const reviewThreads = [whole, { comments: [{ id: "c1" }], commentCount: 1 }];
        return PullRequests.expectAtom("activity", { reviewThreads });
      };
      const send = (failMutation: PullRequestOperationError | null, write = comment) => [
        PullRequests.configureHost(ORIGIN_HOST, { gate: "mutations", failMutation }),
        write,
        PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
      ];
      const answers = [
        PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.joinFork("send"),
      ];
      const reads = (...comments: PullRequestActivity["comments"]) => [
        PullRequests.configureHost(ORIGIN_HOST, { comments }),
        PullRequests.refreshAtom("activity", { execute: true }),
      ];
      const shows = (...comments: ReadonlyArray<Record<string, unknown>>) =>
        PullRequests.expectAtom("activity", { comments, commentCount: comments.length });

      return Story.make({ name: "pr-optimistic-comment", hosts: [ORIGIN_HOST] })(
        ...connectOrigin({
          refreshStream: "silent",
          gate: "mutations",
          detail: makeDetail({ viewer: "Maria" }),
          reviewThreads: [thread, cut],
          commentsTruncated: true,
          topLevelCommentsTruncated: false,
        }),
        PullRequests.openClient(),
        PullRequests.mount(ORIGIN_HOST, [
          { kind: "detail", as: "detail", input: ACTION_REFERENCE },
          { kind: "activity", as: "activity", input: ACTION_REFERENCE },
        ]),
        ...send(refused),
        shows({ body: "Ship it", sending: true }),
        ...answers,
        shows(),
        ...send(null),
        PullRequests.configureHost(ORIGIN_HOST, {
          overviewThreads: [{ ...thread, id: "talk", path: null, line: null, comments: talk }],
        }),
        ...reads(...talk),
        shows({ id: "t1" }, { id: "t2" }, { body: "Ship it", sending: true }),
        PullRequests.configureHost(ORIGIN_HOST, { overviewThreads: [] }),
        ...reads(listed("h1", "Ship  it\n")),
        shows({ id: "h1" }),
        ...answers,
        ...send(null),
        ...answers,
        ...reads(listed("h1", "Ship it")),
        shows({ id: "h1" }, { body: "Ship it", sending: false }),
        ...send(null),
        ...reads(listed("h1", "Ship it"), listed("h2", "Ship it")),
        shows({ id: "h1" }, { id: "h2" }, { body: "Ship it", sending: true }),
        ...reads(listed("h1", "Ship it"), listed("h2", "Ship it")),
        shows({ id: "h1" }, { id: "h2" }, { body: "Ship it", sending: true }),
        ...answers,
        ...reads(listed("h1", "Ship it"), listed("h2", "Ship it"), listed("h3", "Shipped")),
        shows({ id: "h1" }, { id: "h2" }, { id: "h3" }),
        Story.do("the host's copies go by the ids their comments were sent under", () =>
          Effect.sync(() =>
            expect(["h1", "h2", "h3"].map(pullRequestCommentKey)).toEqual([
              "local:2",
              "local:3",
              "local:4",
            ]),
          ),
        ),
        ...send(null),
        ...reads(listed("h4", "By my agent"), {
          ...listed("h6", "Ship it"),
          author: { login: "teammate", name: null, avatarUrl: null },
        }),
        ...answers,
        shows({ id: "h4" }, { id: "h6" }, { body: "Ship it", sending: false }),
        ...reads(listed("h1", "Ship it"), {
          ...listed("h5", "Ship it"),
          author: { login: "maria[bot]", name: null, avatarUrl: null },
        }),
        shows({ id: "h1" }, { id: "h5" }),
        ...send(refused, reply("cut")),
        showsReplies(),
        ...answers,
        ...send(null, reply("cut", paged)),
        showsReplies(),
        showsPaged(paged, { id: "c1" }, { id: "c11" }, { body: "Ship it", sending: true }),
        ...answers,
        ...reads(),
        showsPaged(paged, { id: "c1" }, { id: "c11" }, { body: "Ship it", sending: false }),
        showsPaged(
          [...paged, listed("c12", "Ship it")],
          { id: "c1" },
          { id: "c11" },
          { id: "c12" },
        ),
        ...send(null, reply("whole")),
        showsReplies({ body: "Ship it", sending: true }),
        PullRequests.configureHost(ORIGIN_HOST, {
          reviewThreads: [{ ...thread, commentCount: 2, nextCommentsCursor: "2" }, cut],
        }),
        ...reads(),
        PullRequests.expectAtom("activity", {
          reviewThreads: [{ comments: [{ id: "c1" }], commentCount: 2 }, { id: "cut" }],
        }),
        PullRequests.configureHost(ORIGIN_HOST, { reviewThreads: [thread, cut] }),
        ...reads(diffNote("c1", "Earlier"), listed("h3", "Ship it")),
        showsReplies({ body: "Ship it", sending: true }),
        ...reads(diffNote("c1", "Earlier"), diffNote("r1", "Ship it")),
        showsReplies(),
        ...reads(),
        ...answers,
        ...reads(),
        showsReplies({ body: "Ship it", sending: false }),
        Story.advance("1 minute"),
        showsReplies(),
        ...send(null),
        ...answers,
        Story.advance("50 seconds"),
        ...send(null),
        ...answers,
        ...reads(listed("h7", "Ship it")),
        Story.advance("10 seconds"),
        shows({ id: "h7" }, { body: "Ship it", sending: false }),
      );
    });

    it.effect("keeps optimistic closed state in checks panel while re-read remains pending", () =>
      Story.make({
        name: "pr-optimistic-checks-panel",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          refreshStream: "silent",
          gate: "mutations",
          runActionReply: "summary-reply",
          hold: "checksAfterFirst",
          actionReply: { ...ACTION_REPLY, state: "closed" },
        }),
        PullRequests.openClient({ clearCache: true }),
        PullRequests.mount(ORIGIN_HOST, [
          { kind: "checks", as: "checks", input: ACTION_REFERENCE },
        ]),
        PullRequests.mutate(
          ORIGIN_HOST,
          "runAction",
          { ...ACTION_REFERENCE, action: "close" },
          { fork: "acting" },
        ),
        PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.expectAtom("checks", { state: "closed" }),
        PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.joinFork("acting"),
        PullRequests.expectAtom("checks", { state: "closed" }),
      ),
    );
  });

  describe("cold-start stack persistence and open-detail host-edit refresh", () => {
    it.effect(
      "paints persisted null stack immediately on cold restart while host read stays pending",
      () =>
        Story.make({
          name: "pr-cold-start-stack-persistence",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({ refreshStream: "silent", stack: null }),

          // Populate persisted null stack answer before cold restart.
          PullRequests.openClient(),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "stack", as: "stack", input: ACTION_REFERENCE },
          ]),
          PullRequests.expectAtom("stack", {}, { stackAnswered: true }),
          PullRequests.configureHost(ORIGIN_HOST, { hold: "stack" }),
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
          PullRequests.awaitHostGate(ORIGIN_HOST, "stackRead"),
          PullRequests.expectAtom(
            "stack",
            { _tag: "Success", value: null },
            { raw: true, stackAnswered: false },
          ),
        ),
    );

    it.effect("refreshes open merged detail after 60 seconds of polling", () => {
      const simpleRef: PullRequestRef = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/web",
        number: 1,
      };

      return Story.make({
        name: "pr-merged-detail-polling-refresh",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          refreshStream: "silent",
          detail: makeDetail({ body: "Old description", state: "merged" }),
        }),
        PullRequests.useFakeTimers(),
        PullRequests.openClient(),
        PullRequests.mount(ORIGIN_HOST, [{ kind: "detail", as: "detail", input: simpleRef }], {
          load: "getResult",
        }),
        PullRequests.expectAtom("detail", { body: "Old description" }),
        PullRequests.configureHost(ORIGIN_HOST, {
          detail: makeDetail({ body: "New description", state: "merged" }),
        }),
        PullRequests.advanceFakeTimers(60_000),
        PullRequests.expectHostStats(ORIGIN_HOST, { detail: 1 }),
        PullRequests.advanceFakeTimers(5_000),
        PullRequests.awaitAtom(
          "detail",
          (value) => (value as { readonly body?: string }).body === "New description",
        ),
        PullRequests.expectHostStats(ORIGIN_HOST, { detail: 2 }),
      );
    });
  });

  describe("detail polling follows its readers", () => {
    const simpleRef: PullRequestRef = {
      projectId: ProjectId.make("project-1"),
      repository: "acme/web",
      number: 1,
    };

    const hasBody = (body: string) => (value: unknown) =>
      (value as { readonly body?: string }).body === body;

    it.effect("stops when the last reader leaves and reads once on return", () =>
      Story.make({
        name: "pr-detail-polling-stops-with-last-reader",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({ refreshStream: "silent", detail: makeDetail({ body: "Old" }) }),
        PullRequests.useFakeTimers(),
        PullRequests.openClient(),
        PullRequests.mount(ORIGIN_HOST, [{ kind: "detail", as: "panel", input: simpleRef }], {
          load: "getResult",
        }),
        PullRequests.mount(ORIGIN_HOST, [{ kind: "detail", as: "row", input: simpleRef }], {
          load: "getResult",
        }),
        PullRequests.unmount("panel"),
        PullRequests.configureHost(ORIGIN_HOST, { detail: makeDetail({ body: "Polled" }) }),
        PullRequests.advanceFakeTimers(65_000),
        PullRequests.awaitAtom("row", hasBody("Polled")),
        PullRequests.expectHostStats(ORIGIN_HOST, { detail: 2 }),
        PullRequests.unmount("row"),
        PullRequests.configureHost(ORIGIN_HOST, { detail: makeDetail({ body: "New" }) }),
        PullRequests.advanceFakeTimers(4 * 65_000),
        PullRequests.expectHostStats(ORIGIN_HOST, { detail: 2 }),
        PullRequests.mount(ORIGIN_HOST, [{ kind: "detail", as: "reopened", input: simpleRef }], {
          load: "none",
        }),
        PullRequests.expectAtom("reopened", { body: "Polled" }),
        PullRequests.awaitAtom("reopened", hasBody("New")),
        PullRequests.expectHostStats(ORIGIN_HOST, { detail: 3 }),
      ),
    );
  });

  describe("comments are read again when a view returns", () => {
    const simpleRef: PullRequestRef = {
      projectId: ProjectId.make("project-1"),
      repository: "acme/web",
      number: 1,
    };
    const comment = (id: string) => ({
      id,
      kind: "issue-comment" as const,
      author: null,
      body: id,
      createdAt: "2026-10-27T09:00:00Z",
      url: null,
      path: null,
      reviewState: null,
    });
    const hasComments = (count: number) => (value: unknown) =>
      (value as { readonly comments: ReadonlyArray<unknown> }).comments.length === count;

    it.effect("after a hover already loaded the newer detail, and not inside the stale time", () =>
      Story.make({
        name: "pr-activity-revalidates-on-return",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({ refreshStream: "silent", comments: [comment("first")] }),
        PullRequests.useFakeTimers({ withDate: true }),
        PullRequests.openClient(),
        PullRequests.mount(
          ORIGIN_HOST,
          [
            { kind: "detail", as: "detail", input: simpleRef },
            { kind: "activity", as: "activity", input: simpleRef },
          ],
          { load: "getResult" },
        ),
        PullRequests.unmount("detail"),
        PullRequests.unmount("activity"),
        PullRequests.advanceFakeTimers(30_000),
        PullRequests.mount(ORIGIN_HOST, [{ kind: "activity", as: "soon", input: simpleRef }], {
          load: "none",
        }),
        PullRequests.advanceFakeTimers(0),
        PullRequests.unmount("soon"),
        PullRequests.expectHostStats(ORIGIN_HOST, { activity: 1 }),
        PullRequests.configureHost(ORIGIN_HOST, {
          detail: makeDetail({ updatedAt: "2026-10-27T10:00:00Z" }),
          comments: [comment("first"), comment("second")],
        }),
        PullRequests.advanceFakeTimers(41_000),
        PullRequests.mount(ORIGIN_HOST, [{ kind: "detail", as: "hover", input: simpleRef }], {
          load: "none",
        }),
        PullRequests.awaitAtom(
          "hover",
          (value) =>
            (value as { readonly updatedAt?: string }).updatedAt === "2026-10-27T10:00:00Z",
        ),
        PullRequests.expectHostStats(ORIGIN_HOST, { activity: 1 }),
        PullRequests.mount(ORIGIN_HOST, [{ kind: "activity", as: "reopened", input: simpleRef }], {
          load: "none",
        }),
        PullRequests.expectAtom("reopened", { comments: [{ id: "first" }] }),
        PullRequests.advanceFakeTimers(0),
        PullRequests.awaitAtom("reopened", hasComments(2)),
        PullRequests.expectHostStats(ORIGIN_HOST, { activity: 2 }),
      ),
    );
  });

  describe("shared refresh streams, multi-client sync, scoped filtering, and linked-thread refreshes", () => {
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

    it.effect("shares a single refresh stream across independently created PR readers", () =>
      Story.make({
        name: "pr-shared-refresh-stream",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          refreshStream: "hub",
          summary: makeSummary({ title: "Original title", state: "open" }),
          detail: makeDetail({ title: "Original title", state: "open", observedAt: 100 }),
        }),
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
        PullRequests.expectAtom(["summary", "detail"], { title: "Original title" }),
        PullRequests.awaitStreamSubscription(ORIGIN_HOST, "refresh", 1),
        PullRequests.publishRefresh(ORIGIN_HOST, 0, 0, []),
        PullRequests.expectHostStats(ORIGIN_HOST, { refreshSubscriptions: 1 }),

        PullRequests.configureHost(ORIGIN_HOST, {
          summary: makeSummary({ title: "Updated title", state: "open" }),
          detail: makeDetail({ title: "Updated title", state: "open", observedAt: 100 }),
        }),
        PullRequests.pushStream(ORIGIN_HOST, "refresh", 1),
        PullRequests.awaitAtom(
          "summary",
          (value) => (value as { readonly title?: string }).title === "Updated title",
        ),
        PullRequests.awaitAtom(
          "detail",
          (value) => (value as { readonly title?: string }).title === "Updated title",
        ),
        PullRequests.expectHostStats(ORIGIN_HOST, { refreshSubscriptions: 1 }),
      ),
    );

    it.effect(
      "propagates close, reopen, and merge actions across separate clients via refresh stream",
      () =>
        Story.make({
          name: "pr-multi-client-sync",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "hub",
            summary: makeSummary({ title: "Original title", state: "open" }),
            detail: makeDetail({ title: "Original title", state: "open", observedAt: 100 }),
            listRow: makeListEntry({ state: "open" }),
            runActionReply: "update-state-and-push-refresh",
          }),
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
          PullRequests.awaitStreamSubscription(ORIGIN_HOST, "refresh", 1),
          ...(
            [
              ["close", "closed"],
              ["reopen", "open"],
              ["merge", "merged"],
            ] as const
          ).flatMap(([action, expected]) => [
            PullRequests.mutate(
              ORIGIN_HOST,
              "runAction",
              { ...ACTION_REFERENCE, action },
              { client: "writer" },
            ),
            PullRequests.awaitAtom(
              "detail",
              (value) => (value as { readonly state?: string }).state === expected,
              { client: "reader" },
            ),
            PullRequests.awaitAtom(
              "summary",
              (value) => (value as { readonly state?: string }).state === expected,
              { client: "reader" },
            ),
            PullRequests.awaitAtom(
              "list",
              (value) =>
                (value as { readonly entries?: ReadonlyArray<{ readonly state?: string }> })
                  .entries?.[0]?.state === expected,
              { client: "reader" },
            ),
          ]),
        ),
    );

    it.effect("filters scoped turn, turn-pushed, mutation, and legacy refresh signals", () =>
      Story.make({
        name: "pr-scoped-refresh-filtering",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({
          refreshStream: "hub",
          detail: makeDetail({ title: "Updated title", state: "open", observedAt: 100 }),
          listRow: makeListEntry({ state: "open" }),
          listEmptyWhenProjectScoped: true,
        }),
        PullRequests.openClient({ clearCache: true }),
        PullRequests.mount(ORIGIN_HOST, [
          { kind: "detail", as: "detail1", input: ref1 },
          { kind: "detail", as: "detail2", input: ref2 },
          { kind: "activity", as: "activity", input: ref1 },
          { kind: "list", as: "listP1", input: { state: "open", projectId: p1 } },
          { kind: "list", as: "listP2", input: { state: "open", projectId: p2 } },
          { kind: "listStats", as: "listStats", input: { refs: [ref1] } },
        ]),
        PullRequests.awaitStreamSubscription(ORIGIN_HOST, "refresh", 1),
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
      ),
    );

    it.effect(
      "refreshes sibling checkout lists and cross-project serving project on scoped signals",
      () =>
        Story.make({
          name: "pr-sibling-checkout-and-cross-project-refresh",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "hub",
            listEmptyWhenProjectScoped: true,
            crossRepo: { repository: crossRef.repository, servingProject: p3 },
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "list", as: "listP1", input: { state: "open", projectId: p1 } },
            { kind: "list", as: "listP2", input: { state: "open", projectId: p2 } },
            { kind: "list", as: "listP3", input: { state: "open", projectId: p3 } },
            { kind: "detail", as: "crossDetail", input: crossRef },
            { kind: "activity", as: "activity", input: crossRef },
          ]),
          PullRequests.awaitStreamSubscription(ORIGIN_HOST, "refresh", 1),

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
        ),
    );

    it.effect(
      "narrows standalone stack and activity readers once detail or preview reveals serving project",
      () =>
        Story.make({
          name: "pr-standalone-reader-serving-project-narrowing",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "hub",
            crossRepo: {
              repository: crossRef.repository,
              servingProject: p2,
              previewTitle: "External OSS PR",
              previewUrl: "https://github.example.com/external/oss/pull/9",
            },
          }),

          ...(["stack-detail", "activity-preview"] as const).flatMap((pair, index) => {
            const isStack = pair === "stack-detail";
            const standaloneKey = isStack ? "stack" : "activity";
            const revealerKey = isStack ? "crossDetail" : "preview";
            return [
              PullRequests.resetTraces(),
              PullRequests.openClient({ clearCache: true }),
              PullRequests.mount(ORIGIN_HOST, [
                isStack
                  ? { kind: "stack", as: "standalone", input: crossRef, withRefreshes: true }
                  : { kind: "activity", as: "standalone", input: crossRef },
              ]),
              PullRequests.awaitStreamSubscription(ORIGIN_HOST, "refresh", index + 1),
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
            ];
          }),
        ),
    );

    it.effect(
      "keeps alternate-routed linked summaries refreshable and narrows to origin serving project on fallback",
      () =>
        Story.make({
          name: "pr-routed-summary-narrowing-on-fallback",
          hosts: [ORIGIN_HOST, LOCAL_HOST],
        })(
          ...connectRoutingPair(
            {
              refreshStream: "hub",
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
            },
            {
              failSummary: null,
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
            },
          ),
          PullRequests.openClient(),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "linkedSummary", as: "summary", input: crossRef },
          ]),
          PullRequests.expectAtom("summary", { projectId: p1 }),
          PullRequests.awaitStreamSubscription(ORIGIN_HOST, "refresh", 1),
          PullRequests.expectHostStats(LOCAL_HOST, { summary: 1 }),
          PullRequests.expectHostStats(ORIGIN_HOST, { summary: 0 }),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
            turnSignal(1, p2, "github.example.com", "acme/api"),
            1,
            ["summary"],
          ),
          PullRequests.expectHostStats(LOCAL_HOST, { summary: 2 }),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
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
            ORIGIN_HOST,
            turnSignal(3, p2, "github.example.com", "acme/api"),
            3,
            ["summary"],
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, { summary: 1 }),
          PullRequests.expectAtom("summary", { projectId: p2 }),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
            turnSignal(4, p3, "github.example.com", "acme/other"),
            4,
            ["summary"],
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, { summary: 1 }),

          PullRequests.publishRefresh(
            ORIGIN_HOST,
            turnSignal(5, p2, "github.example.com", "acme/api"),
            5,
            ["summary"],
          ),
          PullRequests.expectHostStats(ORIGIN_HOST, { summary: 2 }),
        ),
    );

    it.effect(
      "shares linked-thread refresh stream across PR and issue atoms, resets dedup on reconnect, and ref-scopes PR refreshes",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
          capabilities: { repositoryIdentity: true, linkedThreadRefreshes: true },
        });

        return Story.make({
          name: "pr-linked-thread-refresh-stream",
          hosts: [origin],
        })(
          PullRequests.setupHost(origin, {
            traceLabel: "origin",
            role: "origin",
            refreshStream: "hub",
            linkedThreadRefreshStream: true,
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          PullRequests.openClient({ awaitCapability: [origin, "linkedThreadRefreshes"] }),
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
          PullRequests.awaitStreamSubscription(origin, "linkedThread", 1),
          PullRequests.awaitStreamSubscription(origin, "refresh", 1),
          PullRequests.expectHostStats(origin, { linkedThreadSubscriptions: 1 }),

          PullRequests.pushStream(origin, "linkedThread", 1),
          PullRequests.takeLinkedThreadReads(origin, "both"),
          PullRequests.expectHostStats(origin, { linkedThreadSubscriptions: 1 }),

          // Re-emitting config snapshot and duplicate revision 1 within the same session must not refetch.
          Story.Host.configure(origin, "re-emit server config snapshot", (host) =>
            host.pushServerConfig({ version: 1, type: "snapshot", config: host.serverConfig }),
          ),
          PullRequests.pushStream(origin, "linkedThread", 1),
          Story.settle(8),
          PullRequests.expectHostStats(origin, { pendingLinkedReads: 0 }),

          // Reconnect resets session dedup so revision 1 refreshes both queries again.
          Story.Client.reconnect(origin, { minGeneration: 2 }),
          PullRequests.awaitStreamSubscription(origin, "linkedThread", 2),
          PullRequests.takeLinkedThreadReads(origin, "both"),
          PullRequests.expectHostStats(origin, { linkedThreadSubscriptions: 2 }),

          PullRequests.pushStream(origin, "linkedThread", 1),
          PullRequests.takeLinkedThreadReads(origin, "both"),
          Story.settle(4),
          PullRequests.expectHostStats(origin, { pendingLinkedReads: 0 }),

          // Ref-scoped PR refresh ignores other PRs and updates only this PR's linked threads.
          PullRequests.awaitStreamSubscription(origin, "refresh", 2),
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
          PullRequests.expectHostStats(origin, { pendingLinkedReads: 0 }),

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
          PullRequests.expectHostStats(origin, { pendingLinkedReads: 0 }),
        );
      },
    );
  });
});
