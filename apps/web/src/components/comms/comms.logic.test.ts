import type { TeamRelayOrgRole, TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { describe, expect, it } from "vite-plus/test";

import {
  messagingPathForLegacyCommsPath,
  orgBotAccess,
  pingPathForLegacyMessagingPath,
  routinePauseText,
  spendText,
  visibleCommsTabs,
} from "./comms.logic";

const connected = (
  orgRole: TeamRelayOrgRole,
  permissions: { invites?: "add" | "request" | "none"; complianceOfficer?: boolean } = {},
): TeamRelayStatus => ({
  url: "wss://relay.test",
  pubkey: "a".repeat(64),
  state: "connected",
  identity: { personId: "p1", email: "a@x.test", displayName: "A", orgRole },
  detail: null,
  permissions: {
    confidentialMode: false,
    complianceOfficer: permissions.complianceOfficer ?? false,
    invites: permissions.invites ?? "none",
  },
  googleNonces: null,
  complianceSession: null,
});

describe("orgBotAccess", () => {
  const service = (answer: boolean | null) => ({
    mode: true,
    command: () => true,
    hostPage: () => answer,
  });

  it("needs both the relay role and the service's permission", () => {
    expect(orgBotAccess(service(true), "admin")).toEqual({ fleetTools: true, approvals: true });
    expect(orgBotAccess(service(false), "admin")).toEqual({ fleetTools: false, approvals: false });
    expect(orgBotAccess(service(true), "member").approvals).toBe(false);
  });

  it("keeps the relay's rule when the service has no answer or isn't there", () => {
    expect(orgBotAccess(service(null), "admin")).toEqual({ fleetTools: true, approvals: true });
    expect(orgBotAccess(null, "admin")).toEqual({ fleetTools: true, approvals: true });
    expect(orgBotAccess(null, null).approvals).toBe(false);
  });
});

describe("visibleCommsTabs", () => {
  it("shows admin tabs only to relay Admins and Super Admins", () => {
    expect(visibleCommsTabs({ botsEnabled: true, status: connected("super_admin") })).toEqual([
      "chat",
      "bots",
      "people",
      "org",
    ]);
    expect(visibleCommsTabs({ botsEnabled: true, status: connected("admin") })).toEqual([
      "chat",
      "bots",
      "people",
      "org",
    ]);
    expect(visibleCommsTabs({ botsEnabled: true, status: connected("member") })).toEqual([
      "chat",
      "bots",
    ]);
    expect(
      visibleCommsTabs({ botsEnabled: true, status: connected("multi_channel_guest") }),
    ).toEqual(["chat", "bots"]);
  });

  it("hides Bots while the bots flag is off", () => {
    expect(visibleCommsTabs({ botsEnabled: false, status: connected("admin") })).toEqual([
      "chat",
      "people",
      "org",
    ]);
  });

  it("gives a Member who may invite People, and an officer Compliance", () => {
    expect(
      visibleCommsTabs({ botsEnabled: false, status: connected("member", { invites: "request" }) }),
    ).toEqual(["chat", "people"]);
    expect(
      visibleCommsTabs({
        botsEnabled: false,
        status: connected("member", { complianceOfficer: true }),
      }),
    ).toEqual(["chat", "compliance"]);
  });

  it("shows only Chat (and Bots) until the relay knows who this is", () => {
    expect(visibleCommsTabs({ botsEnabled: true, status: null })).toEqual(["chat", "bots"]);
    expect(
      visibleCommsTabs({
        botsEnabled: false,
        status: { ...connected("admin"), state: "unbound", identity: null },
      }),
    ).toEqual(["chat"]);
  });
});

describe("routine pause and spend copy", () => {
  it("names system pauses in words and keeps a person's or bot's own reason", () => {
    expect(
      routinePauseText({ by: "system", reason: "repeated_failures", at: "2026-07-01T00:00:00Z" }),
    ).toBe("Paused by the system: failed three times in a row");
    expect(
      routinePauseText({ by: "bot", reason: "nothing to report", at: "2026-07-01T00:00:00Z" }),
    ).toBe("Paused by the bot: nothing to report");
    expect(routinePauseText({ by: "person", reason: "disabled", at: "2026-07-01T00:00:00Z" })).toBe(
      "Turned off by a person",
    );
  });

  it("shows spend against a budget, or alone when there is none", () => {
    expect(spendText(1.2, 5)).toBe("$1.20 of $5.00 today");
    expect(spendText(0.256, null)).toBe("$0.26 today");
  });
});

describe("messagingPathForLegacyCommsPath", () => {
  it("sends old Comms links to Ping, and Comms bots to the org bots page", () => {
    expect(messagingPathForLegacyCommsPath("/comms")).toBe("/ping/chat");
    expect(messagingPathForLegacyCommsPath("/comms/")).toBe("/ping/chat");
    expect(messagingPathForLegacyCommsPath("/comms/chat")).toBe("/ping/chat");
    expect(messagingPathForLegacyCommsPath("/comms/people")).toBe("/ping/people");
    expect(messagingPathForLegacyCommsPath("/comms/compliance/")).toBe("/ping/compliance");
    expect(messagingPathForLegacyCommsPath("/comms/bots")).toBe("/bots/org");
    expect(messagingPathForLegacyCommsPath("/comms/unknown/x")).toBe("/ping/chat");
    expect(messagingPathForLegacyCommsPath("/comms/constructor")).toBe("/ping/chat");
  });
});

describe("pingPathForLegacyMessagingPath", () => {
  it("sends old Messaging links to Ping, preserving each section", () => {
    expect(pingPathForLegacyMessagingPath("/messaging")).toBe("/ping/chat");
    expect(pingPathForLegacyMessagingPath("/messaging/")).toBe("/ping/chat");
    expect(pingPathForLegacyMessagingPath("/messaging/chat")).toBe("/ping/chat");
    expect(pingPathForLegacyMessagingPath("/messaging/people")).toBe("/ping/people");
    expect(pingPathForLegacyMessagingPath("/messaging/org")).toBe("/ping/org");
    expect(pingPathForLegacyMessagingPath("/messaging/compliance/")).toBe("/ping/compliance");
    expect(pingPathForLegacyMessagingPath("/messaging/unknown/x")).toBe("/ping/chat");
  });
});
