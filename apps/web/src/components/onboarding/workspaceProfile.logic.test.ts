import type { TeamRelayOrgRole, TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import type { TruSphereProfileClaims } from "@t3tools/contracts/trusphere";
import { describe, expect, it } from "vite-plus/test";

import { truSphereSignInTransport } from "./truSphereSignIn.logic";
import {
  suggestedWorkspaceProfile,
  workspaceProfileAvailability,
  workspaceProfileLanding,
} from "./workspaceProfile.logic";

const connected = (orgRole: TeamRelayOrgRole, complianceOfficer = false): TeamRelayStatus => ({
  url: "wss://relay.test",
  pubkey: "a".repeat(64),
  state: "connected",
  identity: { personId: "p1", email: "a@x.test", displayName: "A", orgRole },
  detail: null,
  permissions: { confidentialMode: false, complianceOfficer, invites: "none" },
  googleNonces: null,
  complianceSession: null,
});

const claims = (patch: Partial<TruSphereProfileClaims>): TruSphereProfileClaims => ({
  personId: "p1",
  email: "a@x.test",
  displayName: "A",
  department: null,
  roles: [],
  botMaker: false,
  ...patch,
});

describe("workspace focus", () => {
  it("offers Org admin and Compliance only with the relay grant", () => {
    expect(workspaceProfileAvailability("org_admin", null)).toEqual({
      available: false,
      reason: "needs-admin",
    });
    expect(workspaceProfileAvailability("org_admin", connected("member")).available).toBe(false);
    expect(workspaceProfileAvailability("org_admin", connected("admin")).available).toBe(true);
    expect(workspaceProfileAvailability("compliance_officer", connected("admin"))).toEqual({
      available: false,
      reason: "needs-compliance",
    });
    expect(
      workspaceProfileAvailability("compliance_officer", connected("member", true)).available,
    ).toBe(true);
    expect(workspaceProfileAvailability("employee", null).available).toBe(true);
  });

  it("suggests the strongest confirmed grant, then TruSphere's hints", () => {
    expect(suggestedWorkspaceProfile({ status: connected("admin", true), claims: null })).toBe(
      "compliance_officer",
    );
    expect(suggestedWorkspaceProfile({ status: connected("super_admin"), claims: null })).toBe(
      "org_admin",
    );
    expect(
      suggestedWorkspaceProfile({
        status: connected("member"),
        claims: claims({ botMaker: true }),
      }),
    ).toBe("bot_builder");
    expect(
      suggestedWorkspaceProfile({
        status: connected("member"),
        claims: claims({ department: "Platform Engineering" }),
      }),
    ).toBe("engineer");
    expect(
      suggestedWorkspaceProfile({
        status: connected("member"),
        claims: claims({ department: "Customer Care" }),
      }),
    ).toBe("employee");
    expect(suggestedWorkspaceProfile({ status: null, claims: null })).toBe("engineer");
  });

  it("lands on the focus's home, or Chat once its grant is gone", () => {
    expect(workspaceProfileLanding("engineer", null)).toBe("/");
    expect(workspaceProfileLanding("employee", null)).toBe("/messaging/chat");
    expect(workspaceProfileLanding("bot_builder", null)).toBe("/bots");
    expect(workspaceProfileLanding("org_admin", connected("admin"))).toBe("/messaging/people");
    expect(workspaceProfileLanding("org_admin", connected("member"))).toBe("/messaging/chat");
    expect(workspaceProfileLanding("compliance_officer", connected("member", true))).toBe(
      "/messaging/compliance",
    );
    expect(workspaceProfileLanding("compliance_officer", connected("member"))).toBe(
      "/messaging/chat",
    );
  });
});

describe("TruSphere sign-in transport", () => {
  it("uses loopback only with the browser on the server's machine", () => {
    const at = (isElectron: boolean, isPrimaryEnvironment: boolean, pageHostname: string) =>
      truSphereSignInTransport({ isElectron, isPrimaryEnvironment, pageHostname });
    expect(at(true, true, "")).toBe("loopback");
    expect(at(false, true, "localhost")).toBe("loopback");
    expect(at(false, true, "127.0.0.1")).toBe("loopback");
    expect(at(false, true, "app.t3.codes")).toBe("https_code");
    expect(at(false, true, "my-mac.tailnet.ts.net")).toBe("https_code");
    expect(at(true, false, "")).toBe("https_code");
  });
});
