import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  COMPANY_ADMIN_SCOPES,
  COMPANY_MEMBER_SCOPES,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_TEAM_MACHINE_QUOTA,
  type TeamMachineAccessGrant,
} from "@t3tools/contracts/teamMesh";
import { describe, expect, it } from "@effect/vitest";

import {
  parseMachineProxyPath,
  resolveEffectiveMachineAccess,
  scopesForMachineAccess,
} from "./teamAccessPolicy.ts";

const HOME_ENV = EnvironmentId.make("env-hub");
const GPU_ENV = EnvironmentId.make("env-gpu-1");
const COMPANY = ProjectId.make("proj-company");

const makeGrant = (
  overrides: Partial<TeamMachineAccessGrant> & {
    readonly subject: string;
    readonly accessLevel: TeamMachineAccessGrant["accessLevel"];
  },
): TeamMachineAccessGrant => ({
  companyProjectId: COMPANY,
  environmentId: GPU_ENV,
  quota: DEFAULT_TEAM_MACHINE_QUOTA,
  updatedAt: "2026-12-25T00:00:00.000Z" as TeamMachineAccessGrant["updatedAt"],
  ...overrides,
});

describe("teamAccessPolicy", () => {
  it("resolves precedence: owner > machine owner > member grant > role grant > everyone > default", () => {
    const grants: ReadonlyArray<TeamMachineAccessGrant> = [
      makeGrant({ subject: "everyone", accessLevel: "spectate" }),
      makeGrant({ subject: "role:member", accessLevel: "collaborate" }),
      makeGrant({
        subject: "member:alice",
        accessLevel: "operate",
        quota: { ...DEFAULT_TEAM_MACHINE_QUOTA, maxConcurrentThreads: 5, allowTerminal: false },
      }),
    ];

    const owner = resolveEffectiveMachineAccess({
      session: { subject: "cli-issued-session", scopes: COMPANY_ADMIN_SCOPES },
      environmentId: GPU_ENV,
      homeEnvironmentId: HOME_ENV,
      grants,
    });
    expect(owner.accessLevel).toBe("admin");
    expect(owner.quota.maxConcurrentThreads).toBeNull();

    const alice = resolveEffectiveMachineAccess({
      session: { subject: "member:alice", scopes: COMPANY_MEMBER_SCOPES },
      environmentId: GPU_ENV,
      homeEnvironmentId: HOME_ENV,
      grants,
    });
    expect(alice.accessLevel).toBe("operate");
    expect(alice.quota.maxConcurrentThreads).toBe(5);
    expect(alice.quota.allowTerminal).toBe(false);

    const bob = resolveEffectiveMachineAccess({
      session: { subject: "member:bob", scopes: COMPANY_MEMBER_SCOPES },
      environmentId: GPU_ENV,
      homeEnvironmentId: HOME_ENV,
      grants,
    });
    expect(bob.accessLevel).toBe("collaborate");

    const carolOwnsGpu = resolveEffectiveMachineAccess({
      session: { subject: "member:carol", scopes: COMPANY_MEMBER_SCOPES },
      environmentId: GPU_ENV,
      homeEnvironmentId: HOME_ENV,
      grants,
      machineOwnerMemberId: "carol",
    });
    expect(carolOwnsGpu.accessLevel).toBe("admin");

    const admin = resolveEffectiveMachineAccess({
      session: {
        subject: "member:dana",
        scopes: [...COMPANY_MEMBER_SCOPES, AuthAccessWriteScope],
      },
      environmentId: GPU_ENV,
      homeEnvironmentId: HOME_ENV,
      grants: [makeGrant({ subject: "everyone", accessLevel: "spectate" })],
    });
    expect(admin.accessLevel).toBe("spectate");
  });

  it("narrows scopes for spectate and terminal-disabled quotas", () => {
    expect(scopesForMachineAccess("none", DEFAULT_TEAM_MACHINE_QUOTA)).toEqual([]);
    expect(scopesForMachineAccess("spectate", DEFAULT_TEAM_MACHINE_QUOTA)).toEqual([
      AuthOrchestrationReadScope,
      AuthFilesystemReadScope,
    ]);

    const noTerm = scopesForMachineAccess("operate", {
      ...DEFAULT_TEAM_MACHINE_QUOTA,
      allowTerminal: false,
    });
    expect(noTerm).not.toContain(AuthTerminalOperateScope);
    expect(noTerm).not.toContain(AuthTerminalReadScope);
    expect(noTerm).toContain(AuthOrchestrationReadScope);
  });

  it("parses valid proxy paths and rejects traversal", () => {
    expect(parseMachineProxyPath("/api/t4/proxy/env-gpu-1/.well-known/t3/environment")).toEqual({
      environmentId: "env-gpu-1",
      upstreamPath: "/.well-known/t3/environment",
      proxyPrefix: "/api/t4/proxy/env-gpu-1",
    });
    expect(parseMachineProxyPath("/api/t4/proxy/env-gpu-1")).toEqual({
      environmentId: "env-gpu-1",
      upstreamPath: "/",
      proxyPrefix: "/api/t4/proxy/env-gpu-1",
    });
    expect(parseMachineProxyPath("/api/t4/proxy/../secrets")).toBeNull();
    expect(parseMachineProxyPath("/api/other/env-gpu-1/ws")).toBeNull();
  });
});
