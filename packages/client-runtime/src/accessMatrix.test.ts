import type { AuthClientSession, AuthConnectDevice } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  type AccessEnvironment,
  buildAccessClientRows,
  deviceRevocation,
  revokeDevice,
} from "./accessMatrix.ts";
import { environmentAccessLists } from "./environmentAccess.ts";

const OWN = "own-key";
const at = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
const NOW = Date.parse("2026-12-02T00:00:00Z");

const session = (
  id: string,
  key?: string,
  overrides: Partial<AuthClientSession> = {},
): AuthClientSession => ({
  sessionId: AuthSessionId.make(id),
  subject: "client",
  scopes: [],
  method: key === undefined ? "bearer-access-token" : "dpop-access-token",
  client: { label: "Chrome on macOS", deviceType: "desktop" },
  issuedAt: at,
  expiresAt: at,
  lastConnectedAt: at,
  connected: false,
  current: false,
  ...(key === undefined ? {} : { proofKeyThumbprint: key }),
  ...overrides,
});
const environment = (
  id: string,
  clientSessions: AuthClientSession[],
  overrides: Partial<AccessEnvironment> = {},
  approvedKeys: string[] = [],
): AccessEnvironment => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  online: true,
  read: "ready",
  failure: null,
  retrying: false,
  canWrite: true,
  canCreateLink: true,
  approvalRequired: true,
  lists: environmentAccessLists({
    pairingLinks: [],
    clientSessions,
    connectDevices: approvedKeys.map((proofKeyThumbprint): AuthConnectDevice => ({
      proofKeyThumbprint,
      verificationCode: "123-456",
      approvedAt: at,
    })),
  }),
  ...overrides,
});
const rowsOf = (environments: AccessEnvironment[], deviceKey: string | null = OWN) =>
  buildAccessClientRows(environments, deviceKey, NOW, mSource);
const summary = (environments: AccessEnvironment[], deviceKey?: string | null) =>
  rowsOf(environments, deviceKey).map(({ kind, places }) => [
    kind,
    places.map((place) => [
      place.environment.label,
      place.sessions.map(({ sessionId }) => String(sessionId)),
    ]),
  ]);

describe("access clients", () => {
  it("joins sessions by device key and keeps ones without a key apart", () => {
    expect(
      summary([
        environment("mac", [
          session("mine", OWN, { current: true }),
          session("ipad", "ipad"),
          session("ipad-by-link", "ipad"),
          session("chrome-1"),
        ]),
        environment("vps", [session("mine-too", OWN), session("ipad-3", "ipad")], {}, ["phone"]),
        // An older server binds its sessions to keys without naming them.
        environment("old", [session("chrome-2", undefined, { method: "dpop-access-token" })]),
      ]),
    ).toEqual([
      [
        "self",
        [
          ["mac", ["mine"]],
          ["vps", ["mine-too"]],
        ],
      ],
      [
        "device",
        [
          ["mac", ["ipad", "ipad-by-link"]],
          ["vps", ["ipad-3"]],
        ],
      ],
      ["device", [["vps", []]]],
      [
        "sessions",
        [
          ["mac", ["chrome-1"]],
          ["old", ["chrome-2"]],
        ],
      ],
    ]);
  });

  it("revokes a device only where it is listed and may be revoked, and never this device", async () => {
    const environments = [
      environment("mac", [session("mine", OWN, { current: true }), session("a", "ipad")]),
      environment("vps", [session("b", "ipad")], { canWrite: false }),
      environment("elsewhere", [session("mine-too", OWN)]),
      environment("orbit", [], { online: false, read: "pending", lists: null }),
    ];
    const [self, ipad] = rowsOf(environments);
    expect(deviceRevocation(self!, environments, OWN)).toBeNull();
    const revocation = deviceRevocation(ipad!, environments, OWN)!;
    const names = (list: ReadonlyArray<AccessEnvironment>) => list.map(({ label }) => label);
    expect([revocation.targets, revocation.locked, revocation.unknown].map(names)).toEqual([
      ["mac"],
      ["vps"],
      ["orbit"],
    ]);
    const written: string[] = [];
    await revokeDevice(revocation, environments, {
      canWrite: () => true,
      revoke: async (environmentId, key) => {
        written.push(`${environmentId}:${key}`);
        return AsyncResult.success(true);
      },
    });
    expect(written).toEqual(["mac:ipad"]);

    // Until this device knows its own key, any key could be its own.
    const unsure = rowsOf(environments, null).filter(({ kind }) => kind === "device");
    expect(unsure.map((row) => deviceRevocation(row, environments, null))).toEqual([null, null]);
  });

  it("does not take an environment's word for which key is this device's", () => {
    const environments = [
      environment("hostile", [session("mine", "ipad", { current: true })]),
      environment("mac", [session("a", "ipad")]),
    ];
    const ipad = rowsOf(environments).find(({ kind }) => kind === "device")!;
    expect(deviceRevocation(ipad, environments, OWN)?.targets.map(({ label }) => label)).toEqual([
      "mac",
    ]);
  });
});
