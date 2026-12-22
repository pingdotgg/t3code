import {
  IssueTrackerKind,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  PullRequestOperationError,
  SourceControlProviderKind,
  type PullRequestDetail,
  type PullRequestDiffFileContentsResult,
  type PullRequestFilesViewedResult,
  type PullRequestRef,
  type PullRequestRoutingResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { SshConnectionProfile } from "../src/connection/catalog.ts";
import { withPullRequestViewer } from "../src/state/pullRequests.ts";
import * as Story from "../testkit/story/Story.ts";

const encodeJsonUnknown = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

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

  describe("fork PR routing, web targets, diff reads, files viewed, and reviewer/label caching", () => {
    it.effect(
      "preserves the queued viewed-files account when routing after an account switch",
      () => {
        const rejection = new PullRequestOperationError({
          operation: "routeIdentity",
          detail: "The queued account is no longer active.",
        });

        return Story.make({
          name: "pr-routing-viewed-files-queued-account",
          hosts: [ORIGIN_HOST, LOCAL_HOST],
        })(
          ...connectRoutingPair(
            {
              routingResult: { accountId: "456", viewer: "current" },
              failRunActionOnExpectedAccountId: { expectedAccountId: "123", error: rejection },
            },
            {
              routingIdentity: { accountId: "456", viewer: "current" },
            },
          ),
          PullRequests.openClient(),
          PullRequests.route(
            ORIGIN_HOST,
            "setFilesViewed",
            {
              ...ROUTING_REF,
              expectedAccountId: "123",
              files: [{ path: "src/main.ts", viewed: true }],
            },
            { allowFailure: true },
          ),
          PullRequests.expectLastResult({ failureEqual: rejection }),
          PullRequests.expectTrace({
            mutations: [{ environment: "origin", expectedAccountId: "123" }],
          }),
        );
      },
    );

    it.effect("only shares concurrent diff file reads with the same complete reference", () => {
      const base = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/web",
        number: 1,
        changeType: "change" as const,
        oldPath: "src/app.ts",
        newPath: "src/app.ts",
      };
      const host = "forge.test";
      const provider = SourceControlProviderKind.make("gitlab");
      const http = {
        ...base,
        host,
        target: { provider, origin: `http://${host}` },
        expectedAccountId: "account-a",
      };
      const https = { ...http, target: { provider, origin: `https://${host}` } };
      const anotherAccount = { ...http, expectedAccountId: "account-b" };
      const anotherHost = { ...base, host: "another-forge.test" };
      const identities = [
        encodeJsonUnknown([host, provider, `http://${host}`, "account-a"]),
        encodeJsonUnknown([host, provider, `https://${host}`, "account-a"]),
        encodeJsonUnknown([host, provider, `http://${host}`, "account-b"]),
        encodeJsonUnknown([anotherHost.host, null, null, null]),
        encodeJsonUnknown([anotherHost.host, null, null, null]),
      ];

      return Story.make({
        name: "pr-diff-file-contents-single-flight",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({ diffFileContentsMode: "identity-gated" }),
        PullRequests.openClient(),
        PullRequests.mutate(ORIGIN_HOST, "diffFileContents", http, {
          fork: "first",
          startImmediately: true,
        }),
        PullRequests.awaitHostGate(ORIGIN_HOST, "diffFileContents"),
        PullRequests.mutate(ORIGIN_HOST, "diffFileContents", http, {
          fork: "duplicate",
          startImmediately: true,
        }),
        PullRequests.mutate(ORIGIN_HOST, "diffFileContents", https, {
          fork: "otherOrigin",
          startImmediately: true,
        }),
        PullRequests.mutate(ORIGIN_HOST, "diffFileContents", anotherAccount, {
          fork: "otherAccount",
          startImmediately: true,
        }),
        PullRequests.mutate(ORIGIN_HOST, "diffFileContents", anotherHost, {
          fork: "otherHost",
          startImmediately: true,
        }),
        PullRequests.mutate(ORIGIN_HOST, "diffFileContents", anotherHost, {
          fork: "unboundDuplicate",
          startImmediately: true,
        }),
        PullRequests.releaseHostGate(ORIGIN_HOST, "diffFileContents"),
        PullRequests.expectForkValues<PullRequestDiffFileContentsResult>(
          ["first", "duplicate", "otherOrigin", "otherAccount", "otherHost", "unboundDuplicate"],
          (results) => {
            expect(results.map((result) => result.newContents)).toEqual([
              identities[0],
              ...identities,
            ]);
          },
        ),
        PullRequests.expectTrace({ diffFileContentsCalls: identities }),
      );
    });

    it.effect("resends a diff file read after its connection was lost", () => {
      const input = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/web",
        number: 1,
        changeType: "change" as const,
        oldPath: "src/app.ts",
        newPath: "src/app.ts",
      };

      return Story.make({
        name: "pr-diff-file-contents-resend-after-socket-loss",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({ diffFileContentsMode: "drop-socket-once" }),
        PullRequests.openClient(),
        PullRequests.mutate(ORIGIN_HOST, "diffFileContents", input, {
          fork: "diff",
          startImmediately: true,
        }),
        Story.Client.awaitPhase(ORIGIN_HOST, "backoff"),
        Story.Client.retryNow(ORIGIN_HOST),
        Story.Client.awaitConnected(ORIGIN_HOST, { minGeneration: 2 }),
        PullRequests.joinFork("diff"),
        PullRequests.expectLastResult({
          successEqual: { oldContents: "", newContents: "file" },
        }),
        PullRequests.expectHostStats(ORIGIN_HOST, { diffFileContents: 2 }),
      );
    });

    it.effect(
      "reads the quick merge's target and pins its head unless the caller showed one",
      () => {
        const webTarget = {
          provider: SourceControlProviderKind.make("gitlab"),
          origin: "http://forge.test",
        };
        const reference: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          host: "forge.test",
          target: webTarget,
          repository: "acme/web",
          number: 1,
        };
        const baseCapabilities = makeDetail().capabilities;
        const baseViewerPermissions = makeDetail().viewerPermissions;
        const fresh = { ...reference, allowStale: false };

        return Story.make({
          name: "pr-quick-merge-target-and-head-pin",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            detailForTargetOrigin: {
              origin: webTarget.origin,
              match: {
                state: "open",
                isDraft: false,
                headSha: "checked-head",
                capabilities: {
                  ...baseCapabilities,
                  actions: ["merge"],
                  stackActions: true,
                  mergeMethods: ["squash"],
                },
                viewerPermissions: { ...baseViewerPermissions, actions: ["merge"] },
              },
              other: {
                state: "open",
                isDraft: false,
                headSha: "other-head",
                capabilities: {
                  ...baseCapabilities,
                  actions: ["merge"],
                  stackActions: true,
                  mergeMethods: ["merge"],
                },
                viewerPermissions: { ...baseViewerPermissions, actions: ["merge"] },
              },
            },
            stack: null,
          }),
          PullRequests.openClient(),
          PullRequests.mutate(ORIGIN_HOST, "runAction", {
            ...reference,
            action: "merge",
            resolveMergeMethod: (detail: PullRequestDetail) =>
              detail.capabilities.mergeMethods.includes("squash") ? "squash" : "merge",
          }),
          PullRequests.mutate(ORIGIN_HOST, "runAction", {
            ...reference,
            expectedHeadSha: "shown-head",
            action: "merge",
            resolveMergeMethod: (detail: PullRequestDetail) =>
              detail.capabilities.mergeMethods.includes("squash") ? "squash" : "merge",
          }),
          PullRequests.expectTrace({
            detailInputs: [fresh, fresh],
            stackInputs: [fresh, fresh],
            mutationInputsMatch: [
              { ...reference, mergeMethod: "squash", expectedHeadSha: "checked-head" },
              { ...reference, mergeMethod: "squash", expectedHeadSha: "shown-head" },
            ],
          }),
        );
      },
    );

    it.effect(
      "keeps detail and checks reads and action replies scoped by web origin and shares checks across key order",
      () => {
        const http = "http://forge.test";
        const https = "https://forge.test";
        const gitlab = SourceControlProviderKind.make("gitlab");
        const reference = (origin: string): PullRequestRef => ({
          ...ACTION_REFERENCE,
          host: "forge.test",
          target: { provider: gitlab, origin },
        });
        const projectId = ProjectId.make("project-1");

        return Story.make({
          name: "pr-web-origin-scoping-and-checks-key-order",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "silent",
            detailTitleFromOrigin: true,
            checksObservedAtByOrigin: { [http]: 100, [https]: 101 },
            runActionReply: "summary-reply",
            actionReply: { ...ACTION_REPLY, provider: gitlab },
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(ORIGIN_HOST, [
            { kind: "detail", as: "detailHttp", input: reference(http) },
            { kind: "checks", as: "checksHttp", input: reference(http) },
            { kind: "detail", as: "detailHttps", input: reference(https) },
            { kind: "checks", as: "checksHttps", input: reference(https) },
          ]),
          PullRequests.expectAtom("detailHttp", { title: http }),
          PullRequests.expectAtom("detailHttps", { title: https }),
          PullRequests.expectAtom("checksHttp", { observedAt: 100 }),
          PullRequests.expectAtom("checksHttps", { observedAt: 101 }),

          PullRequests.mutate(ORIGIN_HOST, "runAction", { ...reference(http), action: "merge" }),
          PullRequests.expectAtom("detailHttp", { state: "merged" }),
          PullRequests.expectAtom("detailHttps", { state: "open" }),
          PullRequests.expectAtom("checksHttp", { state: "merged" }),
          PullRequests.expectAtom("checksHttps", { state: "open" }),

          // Reference property order shares a single checks read.
          PullRequests.resetTraces(),
          PullRequests.readAtom(ORIGIN_HOST, {
            kind: "checks",
            as: "rowChecks",
            input: { host: "github.com", repository: "acme/web", number: 1, projectId },
          }),
          PullRequests.readAtom(ORIGIN_HOST, {
            kind: "checks",
            as: "panelChecks",
            input: { projectId, host: "github.com", repository: "acme/web", number: 1 },
          }),
          PullRequests.expectHostStats(ORIGIN_HOST, { checks: 1 }),
        );
      },
    );

    it.effect("waits for a fresh check status before clearing a workflow approval", () =>
      Story.make({
        name: "pr-approve-workflows-fresh-checks-wait",
        hosts: [ORIGIN_HOST],
      })(
        ...connectOrigin({ refreshStream: "silent", workflowApprovalChecks: true }),
        PullRequests.openClient({ clearCache: true }),
        PullRequests.mount(
          ORIGIN_HOST,
          [{ kind: "checks", as: "checks", input: ACTION_REFERENCE }],
          { load: "getResult" },
        ),
        PullRequests.expectAtom("checks", { workflowApprovalsRequired: 1 }),

        PullRequests.mutate(
          ORIGIN_HOST,
          "runAction",
          { ...ACTION_REFERENCE, action: "approve-workflows" },
          { fork: "approve" },
        ),
        PullRequests.awaitHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.refreshAtom("checks"),
        PullRequests.awaitHostGate(ORIGIN_HOST, "staleChecks"),
        PullRequests.releaseHostGate(ORIGIN_HOST, "mutation"),
        PullRequests.awaitHostGateBeforeFork(ORIGIN_HOST, "postApprovalChecks", "approve"),
        PullRequests.releaseHostGate(ORIGIN_HOST, "postApprovalChecks"),
        PullRequests.joinFork("approve"),
        PullRequests.expectLastResult("success"),
        PullRequests.expectAtom("checks", { workflowApprovalsRequired: 0 }),
      ),
    );

    it.effect.each(["confirmed", "old-server", "unknown-source", "unknown-account"] as const)(
      "only restores confirmed files-viewed answers offline (%s)",
      (scenario) => {
        const webTarget = {
          provider: SourceControlProviderKind.make(
            scenario === "unknown-account" ? "github" : "gitlab",
          ),
          origin: scenario === "unknown-account" ? "https://forge.test" : "http://forge.test",
        };
        const input: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          host: "forge.test",
          repository: "acme/web",
          number: 7,
          ...(scenario === "unknown-source" ? {} : { target: webTarget }),
        };
        const legacy = encodeJsonUnknown({
          files: [{ path: "old.ts", state: "viewed" }],
          truncated: false,
        });
        const fresh: PullRequestFilesViewedResult = {
          files: [{ path: "new.ts", state: "viewed" }],
          truncated: false,
          ...(scenario === "old-server" ? {} : { target: webTarget }),
        };

        return Story.make({
          name: `pr-files-viewed-offline-${scenario}`,
          hosts: [ORIGIN_HOST],
          initialNetworkStatus: "offline",
        })(
          PullRequests.setupHost(ORIGIN_HOST, { filesViewed: fresh }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitPhase(ORIGIN_HOST, "offline"),
          Story.settle(4),
          PullRequests.seedQueryCache(
            ORIGIN_HOST,
            "environment-data:pull-requests:files-viewed",
            input,
            legacy,
          ),

          // Offline read ignores the legacy key.
          PullRequests.openClient(),
          PullRequests.readAtom(
            ORIGIN_HOST,
            { kind: "filesViewed", as: "offlineBefore", input },
            { allowFailure: true },
          ),
          PullRequests.expectLastResult({ failureTag: "EnvironmentRpcUnavailableError" }),

          // Online read answers and persists only when target+account are confirmed.
          Story.Network.setStatus("online"),
          Story.Client.awaitConnected(ORIGIN_HOST),
          PullRequests.openClient(),
          PullRequests.mount(ORIGIN_HOST, [{ kind: "filesViewed", as: "viewed", input }], {
            load: "getResultSuspend",
          }),
          PullRequests.expectAtom("viewed", { files: fresh.files, truncated: false }),
          PullRequests.awaitFilesViewedAnswer(),
          Story.settle(4),

          // Go offline and verify only confirmed entries restore while legacy entry stays intact.
          Story.Network.setStatus("offline"),
          Story.Host.dropSockets(ORIGIN_HOST),
          Story.Client.awaitPhase(ORIGIN_HOST, "offline"),
          PullRequests.openClient(),
          PullRequests.readAtom(
            ORIGIN_HOST,
            { kind: "filesViewed", as: "offlineAfter", input },
            { allowFailure: true },
          ),
          PullRequests.expectLastResult(
            scenario === "confirmed"
              ? { successEqual: fresh }
              : { failureTag: "EnvironmentRpcUnavailableError" },
          ),
          PullRequests.expectQueryCacheRaw(
            ORIGIN_HOST,
            "environment-data:pull-requests:files-viewed",
            input,
            legacy,
          ),
        );
      },
    );

    it.effect(
      "isolates legacy online files-viewed marks by viewer without sending a repository account pin",
      () => {
        const host = "github.com";
        const provider = SourceControlProviderKind.make("github");
        const reference: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          host,
          repository: "acme/web",
          target: { provider, origin: `https://${host}` },
          number: 7,
        };
        const legacyIdentity = (accountId: string): PullRequestRoutingResult => ({
          host,
          provider,
          viewer: accountId,
          accountId,
          projectTitle: "Web",
          workspaceRoot: "/web",
        });

        return Story.make({
          name: "pr-files-viewed-legacy-viewer-isolation",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            filesViewed: { files: [{ path: "first.ts", state: "viewed" }], truncated: false },
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.readAtom(ORIGIN_HOST, {
            kind: "filesViewed",
            as: "firstViewer",
            input: withPullRequestViewer(reference, legacyIdentity("first")),
          }),
          PullRequests.expectLastResult({
            successMatch: { files: [{ path: "first.ts", state: "viewed" }] },
          }),
          PullRequests.configureHost(ORIGIN_HOST, {
            filesViewed: { files: [{ path: "second.ts", state: "viewed" }], truncated: false },
          }),
          PullRequests.readAtom(ORIGIN_HOST, {
            kind: "filesViewed",
            as: "secondViewer",
            input: withPullRequestViewer(reference, legacyIdentity("second")),
          }),
          PullRequests.expectLastResult({
            successMatch: { files: [{ path: "second.ts", state: "viewed" }] },
          }),
          PullRequests.expectTrace({ filesViewedInputs: [reference, reference] }),
        );
      },
    );

    it.effect(
      "restores verified files-viewed marks offline until the server stops confirming the repository account",
      () => {
        const host = "github.com";
        const provider = SourceControlProviderKind.make("github");
        const reference: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          host,
          target: { provider, origin: `https://${host}` },
          repository: "acme/web",
          number: 7,
        };
        const viewed: PullRequestFilesViewedResult = {
          files: [{ path: "main.ts", state: "viewed" }],
          truncated: false,
          target: reference.target,
        };

        return Story.make({
          name: "pr-files-viewed-verified-offline-revocation",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "silent",
            routingResult: {
              host,
              provider,
              accountId: "123",
              viewer: "viewer",
              repository: reference.repository,
              projectTitle: "Web",
              workspaceRoot: "/web",
            },
            filesViewed: viewed,
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.readVerifiedFilesViewed(ORIGIN_HOST, reference),
          PullRequests.expectLastResult({ successEqual: viewed }),
          PullRequests.expectTrace({
            filesViewedInputs: [{ ...reference, expectedAccountId: "123" }],
          }),
          Story.settle(4),

          // Verified identity + confirmed marks restore offline.
          Story.Network.setStatus("offline"),
          Story.Host.dropSockets(ORIGIN_HOST),
          Story.Client.awaitPhase(ORIGIN_HOST, "offline"),
          PullRequests.openClient(),
          PullRequests.readVerifiedFilesViewed(ORIGIN_HOST, reference),
          PullRequests.expectLastResult({ successEqual: viewed }),

          // Server stops confirming repository; online succeeds without account pin and replaces persisted identity.
          Story.Network.setStatus("online"),
          Story.Client.awaitConnected(ORIGIN_HOST, { minGeneration: 2 }),
          PullRequests.resetTraces(),
          PullRequests.configureHost(ORIGIN_HOST, {
            routingResult: { accountId: "456", repository: undefined },
          }),
          PullRequests.openClient(),
          PullRequests.readVerifiedFilesViewed(ORIGIN_HOST, reference),
          PullRequests.expectLastResult({ successMatch: { files: viewed.files } }),
          PullRequests.expectTrace({ filesViewedInputs: [reference] }),
          Story.settle(4),

          // Going offline again no longer restores unverified repository identity.
          Story.Network.setStatus("offline"),
          Story.Host.dropSockets(ORIGIN_HOST),
          Story.Client.awaitPhase(ORIGIN_HOST, "offline"),
          PullRequests.openClient(),
          PullRequests.readVerifiedFilesViewed(ORIGIN_HOST, reference, { allowFailure: true }),
          PullRequests.expectLastResult({ failureTag: "EnvironmentRpcUnavailableError" }),
        );
      },
    );

    it.effect(
      "keeps live detail reads separate from cached reads and tracks settled online detailReadVersion",
      () => {
        const ref: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: 1,
        };

        return Story.make({
          name: "pr-live-detail-separation-and-read-version",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "silent",
            detailTitleFromAllowStale: true,
            omitDetailObservedAt: true,
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(
            ORIGIN_HOST,
            [
              { kind: "detail", as: "cached", input: ref },
              { kind: "detail", as: "live", input: { ...ref, allowStale: false } },
            ],
            { load: "getResult" },
          ),
          PullRequests.expectAtom(
            "cached",
            { title: "cached checks" },
            { absentProperties: ["observedAt"] },
          ),
          PullRequests.snapshotAtomValue("cached", "first"),
          PullRequests.snapshotDetailReadVersion(ORIGIN_HOST, ref, "v1", { expectPositive: true }),
          PullRequests.expectAtom("live", { title: "latest checks" }),
          PullRequests.expectHostStats(ORIGIN_HOST, { detail: 2 }),

          // In-flight refresh keeps prior read version until settled, then advances it while reusing value.
          PullRequests.configureHost(ORIGIN_HOST, { gateDetailOnRead: 3 }),
          PullRequests.refreshAtom("cached"),
          PullRequests.awaitHostGate(ORIGIN_HOST, "detail"),
          PullRequests.expectDetailReadVersion(ORIGIN_HOST, ref, { equalTo: "v1" }),
          PullRequests.releaseHostGate(ORIGIN_HOST, "detail"),
          PullRequests.awaitAtom("cached", "resultSuspend"),
          PullRequests.expectAtomSameAs("cached", "first"),
          PullRequests.expectDetailReadVersion(ORIGIN_HOST, ref, { greaterThan: "v1" }),
          PullRequests.snapshotDetailReadVersion(ORIGIN_HOST, ref, "v2"),
          PullRequests.configureHost(ORIGIN_HOST, { gateDetailOnRead: null }),

          // Offline refresh does not hit host or advance detailReadVersion.
          Story.Network.setStatus("offline"),
          Story.Host.dropSockets(ORIGIN_HOST),
          Story.Client.awaitPhase(ORIGIN_HOST, "offline"),
          PullRequests.refreshAtom("cached"),
          PullRequests.awaitAtom("cached", "resultSuspend"),
          PullRequests.expectAtom("cached", {}, { absentProperties: ["observedAt"] }),
          PullRequests.expectDetailReadVersion(ORIGIN_HOST, ref, { equalTo: "v2" }),
          PullRequests.expectHostStats(ORIGIN_HOST, { detail: 3 }),

          // Reconnecting and refreshing online advances detailReadVersion and later honors host observedAt.
          Story.Network.setStatus("online"),
          Story.Client.awaitConnected(ORIGIN_HOST, { minGeneration: 2 }),
          PullRequests.refreshAtom("cached"),
          PullRequests.awaitAtom("cached", "resultSuspend"),
          PullRequests.expectAtomSameAs("cached", "first"),
          PullRequests.expectAtom("cached", {}, { absentProperties: ["observedAt"] }),
          PullRequests.expectDetailReadVersion(ORIGIN_HOST, ref, { greaterThan: "v2" }),

          PullRequests.configureHost(ORIGIN_HOST, {
            omitDetailObservedAt: false,
            patchDetail: { observedAt: 27 },
          }),
          PullRequests.refreshAtom("cached"),
          PullRequests.awaitAtom("cached", "resultSuspend"),
          PullRequests.expectAtom("cached", { observedAt: 27 }),
        );
      },
    );

    it.effect(
      "rereads loaded reviewers after a partially failed request without a refresh stream",
      () => {
        const reviewer = { login: "alice", name: null, avatarUrl: null };
        const ref: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          host: "git.sankuai.com",
          repository: "acme/web",
          number: 1,
        };

        return Story.make({
          name: "pr-request-reviewers-partial-failure-reread",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "silent",
            detail: makeDetail({ reviewers: [] }),
            activityReviewers: [],
            reviewerCandidates: {
              candidates: [{ ...reviewer, id: reviewer.login, kind: "user", isRequested: false }],
              truncated: false,
            },
            partialFailRequestReviewers: {
              reviewer,
              error: new PullRequestOperationError({
                operation: "requestReviewers",
                detail: "missinguser was not found.",
              }),
            },
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(
            ORIGIN_HOST,
            [
              { kind: "detail", as: "detail", input: ref },
              { kind: "reviewerCandidates", as: "candidates", input: ref },
              { kind: "activity", as: "activity", input: ref },
            ],
            { load: "getResult" },
          ),
          PullRequests.expectAtom("detail", { reviewers: [] }),
          PullRequests.expectAtom("candidates", { candidates: [{ isRequested: false }] }),
          PullRequests.expectAtom("activity", { reviewers: [] }),

          PullRequests.mutate(
            ORIGIN_HOST,
            "requestReviewers",
            {
              ...ref,
              reviewers: [
                { id: "alice", kind: "user" },
                { id: "missinguser", kind: "user" },
              ],
              requested: true,
            },
            { allowFailure: true },
          ),
          PullRequests.expectLastResult("failure"),
          PullRequests.awaitAtom("detail", "resultSuspend"),
          PullRequests.awaitAtom("candidates", "resultSuspend"),
          PullRequests.awaitAtom("activity", "resultSuspend"),
          PullRequests.expectAtom("detail", { reviewers: [reviewer] }),
          PullRequests.expectAtom("candidates", { candidates: [{ isRequested: true }] }),
          PullRequests.expectAtom("activity", { reviewers: [reviewer] }),
        );
      },
    );

    it.effect(
      "updates cached labels without rereading detail, rereads candidates only on refusal, and preserves labels across failed detail refresh",
      () => {
        const existing = { name: "existing", color: "111111" };
        const addedLabel = { name: "new", color: "abcdef" };
        const ref: PullRequestRef = {
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: 1,
          host: "github.example.com",
        };
        const refusal = new PullRequestOperationError({
          operation: "setLabels",
          detail: "Label change refused.",
        });

        return Story.make({
          name: "pr-set-labels-cache-and-failed-detail-refresh",
          hosts: [ORIGIN_HOST],
        })(
          ...connectOrigin({
            refreshStream: "silent",
            applyLabelsOnHost: true,
            detail: makeDetail({ title: "keep this title", labels: [existing] }),
            labelCandidates: {
              candidates: [
                { ...existing, description: null, isApplied: true },
                { ...addedLabel, description: "description", isApplied: false },
              ],
              truncated: false,
            },
          }),
          PullRequests.openClient({ clearCache: true }),
          PullRequests.mount(
            ORIGIN_HOST,
            [
              { kind: "detail", as: "detail", input: { ...ref, allowStale: false } },
              { kind: "labelCandidates", as: "candidates", input: ref },
            ],
            { load: "getResultSuspend" },
          ),

          // Adding a label updates strict detail and keeps candidate state across unmount/remount.
          PullRequests.mutate(ORIGIN_HOST, "setLabels", {
            ...ref,
            labels: ["new"],
            applied: true,
          }),
          PullRequests.expectLastResult("success"),
          PullRequests.expectAtom("detail", {
            title: "keep this title",
            labels: [existing, addedLabel],
          }),
          PullRequests.unmount("candidates"),
          PullRequests.mount(
            ORIGIN_HOST,
            [{ kind: "labelCandidates", as: "candidates", input: ref }],
            { load: "getResult" },
          ),
          PullRequests.expectAtom("candidates", {
            candidates: [
              { ...existing, description: null, isApplied: true },
              { ...addedLabel, description: "description", isApplied: true },
            ],
          }),

          // Accepted removal does not reread; refused removal rereads candidates only.
          PullRequests.mutate(ORIGIN_HOST, "setLabels", {
            ...ref,
            labels: ["existing"],
            applied: false,
          }),
          PullRequests.expectLastResult("success"),
          PullRequests.configureHost(ORIGIN_HOST, { failMutation: refusal }),
          PullRequests.mutate(
            ORIGIN_HOST,
            "setLabels",
            { ...ref, labels: ["new"], applied: false },
            { allowFailure: true },
          ),
          PullRequests.expectLastResult("failure"),
          PullRequests.awaitAtom("candidates", "settled"),
          PullRequests.expectAtom("detail", { labels: [addedLabel] }),
          PullRequests.expectAtom("candidates", {
            candidates: [
              { name: "existing", isApplied: false },
              { name: "new", isApplied: true },
            ],
          }),
          PullRequests.expectHostStats(ORIGIN_HOST, { detail: 1, labelCandidates: 2 }),

          // A failed detail refresh retains the edited labels until a later refresh succeeds.
          PullRequests.configureHost(ORIGIN_HOST, {
            failDetail: refusal,
            gateDetailOnRead: 2,
          }),
          PullRequests.refreshAtom("detail"),
          PullRequests.awaitHostGate(ORIGIN_HOST, "detail"),
          PullRequests.expectAtom("detail", { labels: [addedLabel] }, { waiting: true }),
          PullRequests.releaseHostGate(ORIGIN_HOST, "detail"),
          PullRequests.awaitAtom("detail", "resultSuspendAllowFailure"),
          PullRequests.expectAtom("detail", { labels: [addedLabel] }, { isFailure: true }),

          PullRequests.configureHost(ORIGIN_HOST, { failDetail: null, gateDetailOnRead: null }),
          PullRequests.refreshAtom("detail"),
          PullRequests.awaitAtom("detail", "resultSuspend"),
          PullRequests.expectAtom("detail", { labels: [existing] }),
          PullRequests.expectHostStats(ORIGIN_HOST, { detail: 3 }),
        );
      },
    );
  });
});
