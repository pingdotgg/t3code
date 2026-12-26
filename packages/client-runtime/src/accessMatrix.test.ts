import type {
  AuthAccessStreamEvent,
  AuthClientSession,
  AuthConnectDevice,
  AuthSessionState,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  type AccessEnvironment,
  buildAccessClientRows,
  createAccessEnvironmentsAtom,
  deviceRevocation,
  deviceRevocationFailure,
  otherClientsRevocationCopy,
  otherClientsTargets,
  revokeDevice,
  withUnansweredPlaces,
} from "./accessMatrix.ts";
import { BearerConnectionProfile } from "./connection/catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./connection/model.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { environmentAccessLists } from "./environmentAccess.ts";
import { matrixColumnLabels } from "./environmentMatrix.ts";
import { RemoteEnvironmentAuthTimeoutError } from "./rpc/http.ts";
import { scopedSwitch } from "./scopedSwitch.ts";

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
  scopes: [],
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

  it("shows a linked machine as one only for a session from that sign-in, and never joins them", () => {
    const client = { label: "T3 Code · cups", deviceType: "bot" as const };
    const environments = [
      environment("mac", [
        session("mine", OWN, { current: true }),
        session("link-1", undefined, { subject: "mcp-client", client }),
        session("phone-with-that-name", undefined, { client }),
      ]),
      environment("vps", [session("link-2", undefined, { subject: "mcp-client", client })]),
      environment("cups", [], { machine: "laptop" }),
    ];
    const rows = rowsOf(environments).filter(({ kind }) => kind === "sessions");
    expect(
      rows.map(({ name, machine, places }) => [
        name,
        machine,
        places.map((p) => p.sessions.length),
      ]),
    ).toEqual([
      ["cups", "laptop", [1, 1]],
      ["T3 Code · cups", null, [1]],
    ]);
    expect(otherClientsRevocationCopy(environments, mSource).message).toContain(
      "Links from other machines stop working: cups.",
    );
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
      isConnected: () => true,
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

  it("revokes others where only an unused pairing link is left, not where nothing is", () => {
    const own = [session("mine", OWN, { current: true })];
    const link = {
      id: "link",
      scopes: [],
      subject: "one-time-token",
      createdAt: "",
      expiresAt: "",
    };
    const empty = environment("empty", own);
    const linked = environment("linked", own);
    const environments = [
      empty,
      { ...linked, lists: { ...linked.lists!, pairingLinks: [link] } },
      environment("locked", [...own, session("a", "ipad")], { canWrite: false }),
    ];
    expect(otherClientsTargets(environments, OWN).map(({ label }) => label)).toEqual(["linked"]);
  });

  it("keeps a device where a revoke got no answer until that environment answers", async () => {
    const mac = environment("mac", [session("a", "ipad")]);
    const vps = environment("vps", [session("b", "ipad")]);
    const [seen] = rowsOf([mac, vps]);
    const outcome = await revokeDevice(deviceRevocation(seen!, [mac, vps], OWN)!, [mac, vps], {
      isConnected: () => true,
      canWrite: () => true,
      revoke: async (environmentId) =>
        environmentId === "mac"
          ? AsyncResult.success(true)
          : AsyncResult.failure(
              Cause.fail(
                new RemoteEnvironmentAuthTimeoutError({
                  requestUrl: "http://127.0.0.1:1/revoke",
                  timeoutMs: 8000,
                }),
              ),
            ),
    });
    expect(deviceRevocationFailure(outcome, "iPad", mSource)?.message).toBe(
      "vps didn't answer.\nRevoked on: mac",
    );

    const frozen = [
      environment("mac", []),
      { ...vps, online: false, read: "pending", canWrite: false, lists: null } as const,
    ];
    const kept = withUnansweredPlaces(rowsOf(frozen)[0], seen, frozen)!;
    expect(kept.places.map((place) => place.environment.label)).toEqual(["vps"]);
    const revocation = deviceRevocation(kept, frozen, OWN)!;
    expect([revocation.targets, revocation.locked]).toEqual([[], []]);

    const answered = [environment("mac", []), environment("vps", [])];
    expect(withUnansweredPlaces(rowsOf(answered)[0], kept, answered)).toBeUndefined();
  });

  it("keeps a list through a refresh, and drops it once its stream has failed", () => {
    const id = EnvironmentId.make("vps");
    const snapshot = AsyncResult.success<AuthAccessStreamEvent, Error>(
      {
        version: 1,
        revision: 1,
        type: "snapshot",
        payload: { pairingLinks: [], clientSessions: [session("a", "ipad")] },
      },
      { waiting: true },
    );
    const changes = Atom.make<AsyncResult.AsyncResult<AuthAccessStreamEvent, Error>>(snapshot);
    const presentation = {
      entry: { enabled: true, target: { label: "vps" } },
      connection: { phase: "connected" },
      serverConfig: null,
    } as unknown as EnvironmentPresentation;
    const grant = { authenticated: true, scopes: ["access:read"] } as unknown as AuthSessionState;
    const atom = createAccessEnvironmentsAtom({
      presentationsAtom: Atom.make(new Map([[id, presentation]])),
      sessionStateAtom: () => Atom.make(AsyncResult.success(grant)),
      accessChanges: () => changes,
    });
    const registry = AtomRegistry.make();
    const read = () => {
      const [found] = registry.get(atom);
      return [found!.read, found!.lists?.clientSessions.length ?? null, found!.retrying];
    };
    expect(read()).toEqual(["ready", 1, false]);
    registry.set(changes, AsyncResult.waitingFrom(Option.some(snapshot)));
    expect(read()).toEqual(["ready", 1, false]);

    const failed = AsyncResult.failWithPrevious(new Error("closed"), {
      previous: Option.some(snapshot),
    });
    registry.set(changes, failed);
    expect(read()).toEqual(["failed", null, false]);
    registry.set(changes, AsyncResult.waitingFrom(Option.some(failed)));
    expect(read()).toEqual(["failed", null, true]);
    registry.set(changes, snapshot);
    expect(read()).toEqual(["ready", 1, false]);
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

  it("tells apart environments with the same name in access settings switches and permissions", () => {
    const firstId = EnvironmentId.make("first");
    const secondId = EnvironmentId.make("second");
    const relayOneId = EnvironmentId.make("r1");
    const relayTwoId = EnvironmentId.make("r2");
    const uniqueId = EnvironmentId.make("mac");
    const bearerPresentation = (
      environmentId: EnvironmentId,
      label: string,
      httpBaseUrl: string,
    ): EnvironmentPresentation => ({
      entry: {
        enabled: true,
        target: new BearerConnectionTarget({
          environmentId,
          label,
          connectionId: `conn-${environmentId}`,
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: `conn-${environmentId}`,
            environmentId,
            label,
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
          }),
        ),
        alternateRoutes: [],
      },
      connection: { phase: "connected", error: null, traceId: null },
      serverConfig: null,
      refusedRouteIds: [],
    });
    const relayPresentation = (
      environmentId: EnvironmentId,
      label: string,
    ): EnvironmentPresentation => ({
      entry: {
        enabled: true,
        target: new RelayConnectionTarget({ environmentId, label }),
        profile: Option.none(),
        alternateRoutes: [],
      },
      connection: { phase: "connected", error: null, traceId: null },
      serverConfig: null,
      refusedRouteIds: [],
    });
    const presentations = new Map<EnvironmentId, EnvironmentPresentation>([
      [firstId, bearerPresentation(firstId, "devbox", "https://first.test")],
      [secondId, bearerPresentation(secondId, "devbox", "https://second.test")],
      [relayOneId, relayPresentation(relayOneId, "relaybox")],
      [relayTwoId, relayPresentation(relayTwoId, "relaybox")],
      [uniqueId, relayPresentation(uniqueId, "mac")],
    ]);
    const grant = { authenticated: true, scopes: ["access:read"] } as unknown as AuthSessionState;
    const emptySnapshot = AsyncResult.success<AuthAccessStreamEvent, Error>({
      version: 1,
      revision: 1,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [] },
    });
    const atom = createAccessEnvironmentsAtom({
      presentationsAtom: Atom.make(presentations),
      sessionStateAtom: () => Atom.make(AsyncResult.success(grant)),
      accessChanges: () => Atom.make(emptySnapshot),
    });
    const registry = AtomRegistry.make();
    const environments = registry.get(atom);

    expect(environments.map(({ label }) => label)).toEqual([
      "devbox · first.test",
      "devbox · second.test",
      "relaybox · r1",
      "relaybox · r2",
      "mac",
    ]);

    const devboxes = environments.slice(0, 2);
    const noneBlocked = { on: null, off: null };
    expect(matrixColumnLabels(devboxes)).toEqual(["devbox · first.test", "devbox · second.test"]);
    expect(
      scopedSwitch(
        [
          { environment: devboxes[0]!, on: true, blocked: noneBlocked },
          { environment: devboxes[1]!, on: false, blocked: noneBlocked },
        ],
        mSource,
      ).note,
    ).toBe("Mixed · off on devbox · second.test");
    expect(
      scopedSwitch(
        [
          { environment: devboxes[0]!, on: false, blocked: noneBlocked },
          { environment: devboxes[1]!, on: true, blocked: noneBlocked },
        ],
        mSource,
      ).note,
    ).toBe("Mixed · off on devbox · first.test");
  });
});
