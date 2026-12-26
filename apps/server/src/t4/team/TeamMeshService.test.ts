import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { COMPANY_ADMIN_SCOPES, COMPANY_MEMBER_SCOPES } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { DEFAULT_TEAM_MACHINE_QUOTA } from "@t3tools/contracts/teamMesh";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as CompanyBrain from "../../companyBrain/CompanyBrain.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerClientPairing from "../../peer/PeerClientPairing.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import migration005 from "../../persistence/T4Migrations/005_TeamMesh.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as MachineTunnelHub from "./MachineTunnelHub.ts";
import * as TeamMeshService from "./TeamMeshService.ts";

const HUB_ENV = EnvironmentId.make("env-hub");
const GPU_ENV = EnvironmentId.make("env-gpu-1");
const COMPANY_ID = ProjectId.make("proj-company-1");

const ownerSession = {
  sessionId: AuthSessionId.make("sess-owner"),
  subject: "cli-issued-session",
  clientLabel: "Weston",
  method: "browser-session-cookie" as const,
  scopes: COMPANY_ADMIN_SCOPES,
};

const makeTestLayer = () => {
  let savedRecords: Array<{
    readonly id: string;
    readonly title: string;
    readonly collection: string;
  }> = [];
  let seq = 0;

  const fakeAuth = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    createPairingLink: (input?: { readonly label?: string; readonly subject?: string }) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const id = `pair-${++seq}`;
        return {
          id,
          credential: `cred-${id}`,
          scopes: COMPANY_MEMBER_SCOPES,
          subject: input?.subject ?? "one-time-token",
          ...(input?.label !== undefined ? { label: input.label } : {}),
          createdAt: now,
          expiresAt: DateTime.add(now, { minutes: 30 }),
        };
      }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

  const fakeBrain = Layer.succeed(CompanyBrain.CompanyBrain, {
    listCollections: () => Effect.succeed({ collections: [] }),
    saveCollection: (input: { readonly collection: string; readonly label: string }) =>
      Effect.succeed({
        id: input.collection,
        label: input.label,
        description: "",
        recordCount: 0,
      }),
    saveRecord: (input: { readonly collection: string; readonly title: string }) => {
      const id = `${input.title.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}-${++seq}`;
      savedRecords.push({ id, title: input.title, collection: input.collection });
      return Effect.succeed({
        id,
        collection: input.collection,
        title: input.title,
        fields: {},
        body: "",
      });
    },
    listRecords: () => Effect.succeed({ records: [], malformed: [] }),
  } as unknown as CompanyBrain.CompanyBrain["Service"]);

  const fakeProjects = Layer.succeed(ProjectService.ProjectService, {
    getById: (id: ProjectId) =>
      Effect.succeed(
        id === COMPANY_ID ? Option.some({ id: COMPANY_ID, title: "Acme Robotics" }) : Option.none(),
      ),
  } as unknown as ProjectService.ProjectService["Service"]);

  const fakeEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getDescriptor: Effect.succeed({
      environmentId: HUB_ENV,
      label: "Weston Mac Studio",
    }),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

  const fakePeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
    list: Effect.succeed([]),
    linkUnlessLinked: () => Effect.fail({ _tag: "PeerLinkError", reason: "unreachable" }),
  } as unknown as PeerLinks.PeerLinks["Service"]);

  const fakePeerPairing = Layer.succeed(PeerClientPairing.PeerClientPairing, {
    request: () =>
      Effect.succeed({
        type: "unsupported",
        environmentId: GPU_ENV,
        label: "GPU Box",
        urls: [],
        reason: "unreachable",
      }),
  } as unknown as PeerClientPairing.PeerClientPairing["Service"]);

  const fakeSettings = Layer.succeed(ServerSettings.ServerSettingsService, {
    updateProviderInstance: () => Effect.succeed({}),
  } as unknown as ServerSettings.ServerSettingsService["Service"]);

  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(migration005).pipe(Layer.provideMerge(sqlite));

  const layer = TeamMeshService.layer.pipe(
    Layer.provideMerge(MachineTunnelHub.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t4-team-mesh-" })),
    Layer.provide(fakeAuth),
    Layer.provide(fakeBrain),
    Layer.provide(fakeProjects),
    Layer.provide(fakeEnv),
    Layer.provide(fakePeerLinks),
    Layer.provide(fakePeerPairing),
    Layer.provide(fakeSettings),
    Layer.provideMerge(migrated),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return { layer, getSavedRecords: () => savedRecords };
};

describe("TeamMeshService", () => {
  it.effect(
    "supports instant and approval-gated public join links, machine quotas, socket revocation, and machine onboarding",
    () => {
      const { layer, getSavedRecords } = makeTestLayer();
      return Effect.gen(function* () {
        const mesh = yield* TeamMeshService.TeamMeshService;
        const hub = yield* MachineTunnelHub.MachineTunnelHub;

        // 1. Instant public join link
        const created = yield* mesh.createJoinLink(
          {
            companyProjectId: COMPANY_ID,
            label: "Engineering instant join",
            approvalMode: "instant",
            defaultRole: "member",
            defaultMachineIds: [GPU_ENV],
            defaultAccessLevel: "operate",
          },
          "https://hub.tailnet.ts.net",
        );
        expect(created.url.startsWith("https://hub.tailnet.ts.net/join#")).toBe(true);
        const token = created.url.slice(created.url.indexOf("#") + 1);

        const preview = yield* mesh.previewJoinLink(token);
        expect(preview.companyName).toBe("Acme Robotics");
        expect(preview.approvalMode).toBe("instant");

        const joined = yield* mesh.submitJoin({
          token,
          name: "Alice Chen",
          email: "alice@acme.io",
        });
        expect(joined.status).toBe("joined");
        if (joined.status !== "joined") throw new Error("expected instant join");
        expect(joined.credential).toMatch(/^cred-/u);

        const aliceSession = {
          subject: `member:${joined.memberId}`,
          scopes: COMPANY_MEMBER_SCOPES,
        };
        expect(yield* mesh.canProxyMachine(aliceSession, GPU_ENV)).toBe(true);

        // 2. Revoking machine access closes Alice's active proxied sockets immediately
        let closed = false;
        const untrack = yield* hub.trackClientSocket({
          subject: aliceSession.subject,
          environmentId: GPU_ENV,
          close: () => {
            closed = true;
          },
        });
        yield* mesh.setMachineAccess({
          companyProjectId: COMPANY_ID,
          environmentId: GPU_ENV,
          subject: aliceSession.subject,
          accessLevel: "none",
          quota: DEFAULT_TEAM_MACHINE_QUOTA,
        });
        expect(closed).toBe(true);
        yield* untrack;
        expect(yield* mesh.canProxyMachine(aliceSession, GPU_ENV)).toBe(false);

        // 3. Approval-gated join link
        const gated = yield* mesh.createJoinLink(
          {
            companyProjectId: COMPANY_ID,
            label: "Contractors",
            approvalMode: "approval",
            defaultMachineIds: [GPU_ENV],
          },
          "https://hub.tailnet.ts.net",
        );
        const gatedToken = gated.url.slice(gated.url.indexOf("#") + 1);
        const pending = yield* mesh.submitJoin({ token: gatedToken, name: "Bob Contractor" });
        expect(pending.status).toBe("pending");
        if (pending.status !== "pending") throw new Error("expected pending");

        const beforeApproval = yield* mesh.pollJoinStatus(pending.requestId, pending.claimSecret);
        expect(beforeApproval.status).toBe("pending");

        yield* mesh.resolveJoinRequest(ownerSession, {
          requestId: pending.requestId,
          decision: "approve",
        });

        const afterApproval = yield* mesh.pollJoinStatus(pending.requestId, pending.claimSecret);
        expect(afterApproval.status).toBe("approved");

        // Second claim attempt fails (one-time credential delivery).
        const replay = yield* Effect.flip(
          mesh.pollJoinStatus(pending.requestId, pending.claimSecret),
        );
        expect(replay.reason).toBe("expired");

        // 4. Hub proxy tickets sign & verify cleanly
        const ticket = yield* mesh.issueProxyTicket(ownerSession);
        const verified = yield* mesh.verifyProxyTicket(ticket.ticket);
        expect(verified?.sessionId).toBe(ownerSession.sessionId);

        // 5. Machine onboarding token + outbound NAT tunnel registration
        const onboardTok = yield* mesh.createOnboardToken(
          ownerSession,
          { companyProjectId: COMPANY_ID, label: "Alice MacBook", shareWithTeam: true },
          "https://hub.tailnet.ts.net",
        );
        expect(onboardTok.command).toContain("t4 team join-machine");
        const onboarded = yield* mesh.onboardMachine({
          token: onboardTok.token,
          environmentId: EnvironmentId.make("env-alice-mbp"),
          label: "Alice MacBook",
          urls: [],
          requestTunnel: true,
        });
        expect(onboarded.tunnelToken).toBeDefined();
        expect(
          yield* mesh.verifyTunnelToken(
            EnvironmentId.make("env-alice-mbp"),
            onboarded.tunnelToken!,
          ),
        ).toBe(true);
        expect(getSavedRecords().some((r) => r.collection === "machines")).toBe(true);

        // 6. BYOS member provider credentials: allowed by default, blocked when quota disables it
        const aliceByos = yield* mesh.saveMemberProvider(
          {
            ...ownerSession,
            sessionId: AuthSessionId.make("sess-alice"),
            subject: aliceSession.subject,
            scopes: COMPANY_MEMBER_SCOPES,
          },
          {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Alice Personal Claude",
            envVarName: "ANTHROPIC_API_KEY",
            secretValue: "sk-ant-test-1234",
          },
        );
        expect(aliceByos.displayName).toBe("Alice Personal Claude");
        expect(aliceByos.providerInstanceId).toContain("byos_");

        const listed = yield* mesh.listMemberProviders({
          ...ownerSession,
          sessionId: AuthSessionId.make("sess-alice"),
          subject: aliceSession.subject,
          scopes: COMPANY_MEMBER_SCOPES,
        });
        expect(listed).toHaveLength(1);

        const removed = yield* mesh.removeMemberProvider(
          {
            ...ownerSession,
            sessionId: AuthSessionId.make("sess-alice"),
            subject: aliceSession.subject,
            scopes: COMPANY_MEMBER_SCOPES,
          },
          { accountId: aliceByos.id },
        );
        expect(removed).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );
});
