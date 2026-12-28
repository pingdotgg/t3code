import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TEAM_RELAY_KEY_SECRET } from "./nip98.ts";
import * as TeamRelay from "./TeamRelay.ts";

const RELAY = "wss://relay.example.test/";

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly params: ReadonlyArray<unknown>;
  readonly pubkey: string;
}

const GOOGLE = "https://relay.example.test/auth/google";

/**
 * A relay that checks NIP-98 the way team-relay does (signature, kind, u, method, payload hash,
 * each event id used once) and answers from `answer`, keyed by method. `POST /auth/google` is
 * seen as method "auth/google" with the ID token as its one param.
 */
const fakeRelay = (
  seen: Array<Seen>,
  answer: (method: string, pubkey: string) => { status: number; body: unknown },
) => {
  const used = new Set<string>();
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
        const header = request.headers["authorization"] ?? "";
        const event = JSON.parse(
          Buffer.from(header.replace(/^Nostr /, ""), "base64").toString("utf8"),
        );
        const id = bytesToHex(
          sha256(
            new TextEncoder().encode(
              JSON.stringify([
                0,
                event.pubkey,
                event.created_at,
                event.kind,
                event.tags,
                event.content,
              ]),
            ),
          ),
        );
        const tag = (name: string) => event.tags.find((t: string[]) => t[0] === name)?.[1];
        const google = request.url === GOOGLE;
        const valid =
          id === event.id &&
          schnorr.verify(event.sig, event.id, event.pubkey) &&
          event.kind === 27235 &&
          tag("u") === (google ? GOOGLE : RELAY) &&
          tag("method") === "POST" &&
          tag("payload") === bytesToHex(sha256(body)) &&
          request.headers["content-type"] ===
            (google ? "application/json" : "application/nostr+json+rpc");
        if (!valid)
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "bad NIP-98" }, { status: 401 }),
          );
        // team-relay docs/admin-api.md: an event id is single use; a second request is `replayed`.
        if (used.has(event.id))
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "already used", reason: "replayed" }, { status: 401 }),
          );
        used.add(event.id);
        const parsed = JSON.parse(new TextDecoder().decode(body));
        const { method, params } = google
          ? { method: "auth/google", params: [parsed.idToken] }
          : parsed;
        seen.push({ url: request.url, method, params, pubkey: event.pubkey });
        const reply = answer(method, event.pubkey);
        return HttpClientResponse.fromWeb(
          request,
          Response.json(reply.body, { status: reply.status }),
        );
      }),
    ),
  );
};

/** The address this server listens on, as the HTTP server reports it once bound. */
const listeningOn = (address: NetAddress.SocketAddress) =>
  Layer.succeed(HttpServer.HttpServer, HttpServer.make({ serve: () => Effect.void, address }));

const layerFor = (
  settings: Partial<ServerSettings>,
  relay: Layer.Layer<HttpClient.HttpClient>,
  server:
    | Layer.Layer<never>
    | Layer.Layer<HttpServer.HttpServer>
    | Layer.Layer<ServerEnvironment.ServerEnvironment> = Layer.empty,
  binding: Layer.Layer<never> | Layer.Layer<KevBinding.KevBinding> = Layer.empty,
) => {
  const secrets = new Map<string, Uint8Array>();
  let counter = 0;
  return {
    secrets,
    layer: TeamRelay.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          relay,
          server,
          binding,
          Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, ...settings }),
          }),
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (name) => Effect.succeed(Option.fromNullishOr(secrets.get(name))),
            getOrCreateRandom: (name, bytes) =>
              Effect.sync(() => {
                const existing = secrets.get(name);
                if (existing) return existing;
                const created = new Uint8Array(bytes).fill(++counter);
                secrets.set(name, created);
                return created;
              }),
            remove: (name) => Effect.sync(() => void secrets.delete(name)),
          }),
        ),
      ),
    ),
  };
};

const BOB = { personId: "p-bob", email: "bob@x.test", displayName: "Bob", orgRole: "admin" };

type InviteDecision = "allow" | "request" | "deny";
/** `teamrelay.mypermissions` as the relay answers it. */
const permissions = (
  overrides: {
    confidentialMode?: boolean;
    complianceOfficer?: boolean;
    complianceSession?: { expiresAt: string } | null;
    member?: InviteDecision;
  } = {},
) => ({
  status: 200,
  body: {
    result: {
      confidentialMode: overrides.confidentialMode ?? false,
      complianceOfficer: overrides.complianceOfficer ?? false,
      complianceSession: overrides.complianceSession ?? null,
      invite: { member: overrides.member ?? "allow", guest: "deny" },
    },
  },
});

describe("TeamRelay", () => {
  it.effect("is not configured without a URL, and makes no key or call", () => {
    const seen: Seen[] = [];
    const { layer, secrets } = layerFor(
      { teamRelayUrl: "" },
      fakeRelay(seen, () => ({ status: 200, body: {} })),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect(yield* relay.status).toEqual({
        url: null,
        pubkey: null,
        state: "not-configured",
        identity: null,
        detail: null,
        permissions: null,
        googleNonces: null,
        complianceSession: null,
      });
      expect(yield* Effect.flip(relay.people)).toMatchObject({ reason: "not-configured" });
      expect(seen).toEqual([]);
      expect(secrets.size).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("signs calls with its stored key; the relay names who it belongs to", () => {
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, (method) =>
        method === "teamrelay.whoami"
          ? { status: 200, body: { result: BOB } }
          : method === "teamrelay.mypermissions"
            ? permissions({ confidentialMode: true })
            : { status: 400, body: { error: "?" } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const status = yield* relay.status;
      expect(status).toMatchObject({
        url: RELAY,
        state: "connected",
        identity: BOB,
        detail: null,
        permissions: { confidentialMode: true, complianceOfficer: false, invites: "add" },
        complianceSession: null,
      });
      expect(status.pubkey).toMatch(/^[0-9a-f]{64}$/);
      // The relay's bindNonce and stepUpNonce for this key.
      const hex = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));
      expect(status.googleNonces).toEqual({
        bind: hex(`team-relay-bind:${status.pubkey}`),
        stepUp: hex(`team-relay-stepup:${status.pubkey}`),
      });
      // The same key every time, posted to the relay's https form.
      yield* relay.status;
      expect(seen.map((s) => [s.url, s.method, s.pubkey])).toEqual([
        ["https://relay.example.test/", "teamrelay.whoami", status.pubkey],
        ["https://relay.example.test/", "teamrelay.mypermissions", status.pubkey],
        ["https://relay.example.test/", "teamrelay.whoami", status.pubkey],
        ["https://relay.example.test/", "teamrelay.mypermissions", status.pubkey],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("identical calls made in the same second are each accepted, not replays", () => {
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, (method) =>
        method === "teamrelay.mypermissions"
          ? permissions()
          : { status: 400, body: { error: "?" } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      // The chat page refetches its overview several times at once; each reads permissions.
      yield* Effect.all([relay.myPermissions, relay.myPermissions, relay.myPermissions], {
        concurrency: "unbounded",
      });
      expect(seen.map((s) => s.method)).toEqual([
        "teamrelay.mypermissions",
        "teamrelay.mypermissions",
        "teamrelay.mypermissions",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("an unknown key is unbound; a broken relay is unreachable", () => {
    let mode: "unbound" | "down" = "unbound";
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay([], () =>
        mode === "unbound"
          ? { status: 403, body: { error: "this key doesn't belong to an active person" } }
          : { status: 500, body: "<html>" },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect(yield* relay.status).toMatchObject({
        state: "unbound",
        identity: null,
        detail: "this key doesn't belong to an active person",
      });
      mode = "down";
      expect(yield* relay.status).toMatchObject({ state: "unreachable" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("maps admin actions to NIP-86 calls and passes the relay's refusals through", () => {
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, (method) =>
        method === "teamrelay.setrole"
          ? { status: 403, body: { error: "can't change admin to super_admin" } }
          : { status: 200, body: { result: true } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      yield* relay.admin({
        _tag: "addPerson",
        email: "n@x.test",
        displayName: "N",
        orgRole: "single_channel_guest",
        guestExpiresAt: "2027-01-01T00:00:00Z",
      });
      yield* relay.admin({ _tag: "deactivate", personId: "p1" });
      yield* relay.admin({ _tag: "reactivate", personId: "p1" });
      yield* relay.admin({ _tag: "addKey", personId: "p1", pubkey: "a".repeat(64) });
      yield* relay.admin({ _tag: "revokeKey", pubkey: "a".repeat(64), reason: "lost" });
      yield* relay.admin({
        _tag: "requestInvite",
        email: "r@x.test",
        displayName: "R",
        orgRole: "member",
      });
      yield* relay.admin({ _tag: "decideInvite", requestId: "q1", decision: "decline" });
      yield* relay.admin({
        _tag: "setOrgSettings",
        patch: { membersCanInvite: true, threadShareCaps: { member: "view" } },
      });
      yield* relay.admin({ _tag: "createGroup", name: "Legal" });
      yield* relay.admin({ _tag: "archiveGroup", groupId: "g1" });
      yield* relay.admin({ _tag: "addGroupMember", groupId: "g1", personId: "p1" });
      yield* relay.admin({ _tag: "removeGroupMember", groupId: "g1", personId: "p1" });
      yield* relay.admin({ _tag: "grantConfidential", subjectType: "group", subjectId: "g1" });
      yield* relay.admin({ _tag: "revokeConfidential", subjectType: "person", subjectId: "p1" });
      yield* relay.admin({ _tag: "grantCompliance", personId: "p1" });
      yield* relay.admin({ _tag: "revokeCompliance", personId: "p1" });
      yield* relay.admin({
        _tag: "setRetention",
        scope: "channel_kind",
        target: "dm",
        keepDays: null,
      });
      yield* relay.admin({ _tag: "startComplianceSession", idToken: "step-up" }, "client-a");
      yield* relay.admin(
        { _tag: "createHold", hold: { caseId: "C-1", custodians: ["p1"] } },
        "client-a",
      );
      yield* relay.admin({ _tag: "releaseHold", holdId: "h1" }, "client-a");
      yield* relay.admin({ _tag: "approveBot", pubkey: "b".repeat(64) });
      yield* relay.admin({ _tag: "disableBot", pubkey: "b".repeat(64) });
      yield* relay.admin({ _tag: "enableBot", pubkey: "b".repeat(64) });
      expect(
        yield* Effect.flip(
          relay.admin({ _tag: "setRole", personId: "p1", orgRole: "super_admin" }),
        ),
      ).toMatchObject({
        reason: "refused",
        status: 403,
        detail: "can't change admin to super_admin",
      });
      expect(seen.map((s) => [s.method, s.params])).toEqual([
        ["teamrelay.addperson", ["n@x.test", "N", "single_channel_guest", "2027-01-01T00:00:00Z"]],
        ["teamrelay.deactivate", ["p1"]],
        ["teamrelay.reactivate", ["p1"]],
        ["teamrelay.addkey", ["p1", "a".repeat(64)]],
        ["banpubkey", ["a".repeat(64), "lost"]],
        ["teamrelay.requestinvite", ["r@x.test", "R", "member"]],
        ["teamrelay.decideinvite", ["q1", "decline"]],
        [
          "teamrelay.setorgsettings",
          [{ membersCanInvite: true, threadShareCaps: { member: "view" } }],
        ],
        ["teamrelay.creategroup", ["Legal"]],
        ["teamrelay.archivegroup", ["g1"]],
        ["teamrelay.addgroupmember", ["g1", "p1"]],
        ["teamrelay.removegroupmember", ["g1", "p1"]],
        ["teamrelay.grantconfidential", ["group", "g1"]],
        ["teamrelay.revokeconfidential", ["person", "p1"]],
        ["teamrelay.grantcompliance", ["p1"]],
        ["teamrelay.revokecompliance", ["p1"]],
        ["teamrelay.setretention", ["channel_kind", "dm", null]],
        ["teamrelay.compliance.startsession", ["step-up"]],
        ["teamrelay.compliance.createhold", [{ caseId: "C-1", custodians: ["p1"] }]],
        ["teamrelay.compliance.releasehold", ["h1"]],
        ["teamrelay.approvebot", ["b".repeat(64)]],
        ["teamrelay.disablebot", ["b".repeat(64)]],
        ["teamrelay.enablebot", ["b".repeat(64)]],
        ["teamrelay.setrole", ["p1", "super_admin"]],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the people list, and refuses one it can't understand", () => {
    let body: unknown = [
      {
        id: "p1",
        email: "a@x.test",
        displayName: "A",
        orgRole: "member",
        status: "active",
        guestExpiresAt: null,
        keys: [],
      },
    ];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay([], () => ({ status: 200, body: { result: body } })),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect((yield* relay.people).map((p) => p.email)).toEqual(["a@x.test"]);
      body = [{ id: "p1" }];
      expect(yield* Effect.flip(relay.people)).toMatchObject({ reason: "failed" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists the relay's bots, and refuses a list it can't understand", () => {
    const seen: Seen[] = [];
    const teamBot = {
      pubkey: "c".repeat(64),
      id: "b1",
      name: "Helper",
      kind: "team",
      ownerId: "p1",
      host: "d".repeat(64),
      registeredAt: "2026-12-09T00:00:00.000Z",
      approvedAt: null,
      approvedBy: null,
      disabledAt: null,
      disabledBy: null,
    };
    let body: unknown = [teamBot];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, () => ({ status: 200, body: { result: body } })),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect(yield* relay.bots).toEqual([teamBot]);
      expect(seen.map((s) => [s.method, s.params])).toEqual([["teamrelay.listbots", []]]);
      body = [{ pubkey: "c".repeat(64), name: "Helper" }];
      expect(yield* Effect.flip(relay.bots)).toMatchObject({ reason: "failed" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rotating replaces the key", () => {
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay([], () => ({ status: 403, body: { error: "unknown key" } })),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const before = (yield* relay.status).pubkey;
      const after = (yield* relay.rotateKey).pubkey;
      expect(after).toMatch(/^[0-9a-f]{64}$/);
      expect(after).not.toBe(before);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rotating ends the TruSphere binding before the old key goes", () => {
    const events: Array<string> = [];
    const { layer, secrets } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay([], () => ({ status: 403, body: { error: "unknown key" } })),
      Layer.empty,
      Layer.mock(KevBinding.KevBinding)({
        replaceKey: (remove) => {
          const seen = Effect.sync(
            () => void events.push(secrets.has(TEAM_RELAY_KEY_SECRET) ? "with key" : "without key"),
          );
          return seen.pipe(Effect.andThen(remove), Effect.andThen(seen), Effect.as(true));
        },
        status: Effect.succeed({ state: "not-bound", expiresAt: null, lastFailure: null }),
      }),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      yield* relay.status;
      yield* relay.rotateKey;
      // The key goes as a write of the binding, so Work never serves on a binding for a key that
      // is gone, and no read runs across the removal.
      expect(events).toEqual(["with key", "without key"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the invite mode from the relay and never files a request to find it", () => {
    let member: InviteDecision = "request";
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, (method) => {
        if (method === "teamrelay.whoami")
          return { status: 200, body: { result: { ...BOB, orgRole: "member" } } };
        if (method === "teamrelay.mypermissions") return permissions({ member });
        return { status: 403, body: { error: "?" } };
      }),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect((yield* relay.status).permissions?.invites).toBe("request");
      member = "allow";
      expect((yield* relay.status).permissions?.invites).toBe("add");
      member = "deny";
      expect((yield* relay.status).permissions?.invites).toBe("none");
      expect(seen.map((s) => s.method)).not.toContain("teamrelay.requestinvite");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "binds the key at /auth/google, signed by that key, and passes refusals through",
    () => {
      const seen: Seen[] = [];
      let reply = { status: 200, body: { personId: "p-bob", orgRole: "admin" } as unknown };
      const { layer } = layerFor(
        { teamRelayUrl: RELAY },
        fakeRelay(seen, () => reply),
      );
      return Effect.gen(function* () {
        const relay = yield* TeamRelay.TeamRelay;
        yield* relay.admin({ _tag: "bindGoogle", idToken: "id-token" });
        const pubkey = (yield* relay.rotateKey).pubkey;
        reply = { status: 403, body: { error: "this Google account can't sign in to this org" } };
        expect(
          yield* Effect.flip(relay.admin({ _tag: "bindGoogle", idToken: "id-token-2" })),
        ).toMatchObject({
          reason: "refused",
          status: 403,
          detail: "this Google account can't sign in to this org",
        });
        const binds = seen.filter((s) => s.method === "auth/google");
        expect(binds.map((s) => [s.url, s.params])).toEqual([
          [GOOGLE, ["id-token"]],
          [GOOGLE, ["id-token-2"]],
        ]);
        expect(binds[1]?.pubkey).toBe(pubkey);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reads org admin in one go, and refuses an answer it can't understand", () => {
    let groups: unknown = [
      { id: "g1", name: "Legal", createdAt: "2026-12-01T00:00:00Z", memberIds: ["p1"] },
    ];
    const org: Record<string, unknown> = {
      "teamrelay.getorgsettings": {
        membersCanCreateChannels: true,
        membersCanInvite: false,
        guestsEnabled: true,
        confidentialModeEnabled: false,
        threadShareCaps: {
          super_admin: "full",
          admin: "full",
          member: "prompt",
          multi_channel_guest: "view",
          single_channel_guest: "view",
        },
      },
      "teamrelay.listgrants": {
        confidential: [
          {
            subjectType: "group",
            subjectId: "g1",
            grantedBy: "p-bob",
            grantedAt: "2026-12-02T00:00:00Z",
          },
        ],
        compliance: [],
      },
      "teamrelay.listinviterequests": [],
      "teamrelay.listfullaccessshares": [
        {
          thread: "t3-abc",
          ownerId: "p-bob",
          subjectType: "person",
          subjectId: "p-ann",
          grantedBy: "p-bob",
          grantedAt: "2026-12-04T00:00:00Z",
        },
      ],
      "teamrelay.listretention": [
        { scope: "org", target: "", keepDays: null, setBy: "p-bob", setAt: "2026-12-03T00:00:00Z" },
      ],
    };
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay([], (method) =>
        method === "teamrelay.listgroups"
          ? { status: 200, body: { result: groups } }
          : method in org
            ? { status: 200, body: { result: org[method] } }
            : { status: 400, body: { error: "?" } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const read = yield* relay.org;
      expect(read.groups.map((g) => g.name)).toEqual(["Legal"]);
      expect(read.settings.threadShareCaps.member).toBe("prompt");
      expect(read.grants.confidential[0]?.subjectId).toBe("g1");
      expect(read.retention[0]?.keepDays).toBeNull();
      expect(read.fullAccessShares.map((share) => [share.thread, share.subjectId])).toEqual([
        ["t3-abc", "p-ann"],
      ]);
      groups = [{ id: "g1" }];
      expect(yield* Effect.flip(relay.org)).toMatchObject({ reason: "failed" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("a compliance session belongs to the client that stepped up", () => {
    const seen: Seen[] = [];
    let session: { expiresAt: string } | null = null;
    let complianceOfficer = true;
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, (method) => {
        switch (method) {
          case "teamrelay.whoami":
            return { status: 200, body: { result: BOB } };
          case "teamrelay.mypermissions":
            return permissions({ complianceOfficer, complianceSession: session });
          case "teamrelay.compliance.startsession":
            session = { expiresAt: "2026-12-05T01:00:00.000Z" };
            return { status: 200, body: { result: { sessionId: "s1", ...session } } };
          case "teamrelay.compliance.endsession":
            session = null;
            return { status: 200, body: { result: { ended: 1 } } };
          case "teamrelay.compliance.listholds":
            return { status: 200, body: { result: [] } };
          default:
            return { status: 400, body: { error: "?" } };
        }
      }),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect((yield* relay.status).complianceSession).toBeNull();
      expect(yield* Effect.flip(relay.holds("client-a"))).toMatchObject({
        reason: "refused",
        detail: "Step up to open a compliance session on this device.",
      });
      yield* relay.admin({ _tag: "startComplianceSession", idToken: "step-up" }, "client-a");
      const { pubkey } = yield* relay.status;
      expect((yield* relay.status).complianceSession).toEqual({
        expiresAt: "2026-12-05T01:00:00.000Z",
        sessionId: "s1",
        officerPersonId: "p-bob",
        pubkey,
        clientSessionId: "client-a",
      });
      expect(yield* relay.holds("client-a")).toEqual([]);
      // Another client of this server shares the key, but not the session.
      expect(yield* Effect.flip(relay.holds("client-b"))).toMatchObject({
        reason: "refused",
        detail:
          "This compliance session is open on another device. End it, then step up on this one.",
      });
      expect(
        yield* Effect.flip(relay.compliance({ _tag: "holdHistory", holdId: "h1" }, "client-b")),
      ).toMatchObject({ reason: "refused" });
      expect(
        yield* Effect.flip(relay.admin({ _tag: "releaseHold", holdId: "h1" }, "client-b")),
      ).toMatchObject({ reason: "refused" });
      // Any client can end it, which is how one left open elsewhere is closed.
      yield* relay.admin({ _tag: "endComplianceSession" }, "client-b");
      expect((yield* relay.status).complianceSession).toBeNull();
      expect(yield* Effect.flip(relay.holds("client-a"))).toMatchObject({ reason: "refused" });
      // A session this server didn't open, or lost on restart, shows as closed.
      session = { expiresAt: "2026-12-05T03:00:00.000Z" };
      expect((yield* relay.status).complianceSession).toBeNull();
      yield* relay.admin({ _tag: "startComplianceSession", idToken: "again" }, "client-b");
      complianceOfficer = false;
      expect((yield* relay.status).complianceSession).toBeNull();
      expect(
        seen
          .filter((s) => s.method.startsWith("teamrelay.compliance"))
          .map((s) => [s.method, s.params]),
      ).toEqual([
        ["teamrelay.compliance.startsession", ["step-up"]],
        ["teamrelay.compliance.listholds", []],
        ["teamrelay.compliance.endsession", []],
        ["teamrelay.compliance.startsession", ["again"]],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the compliance directory once per call and refuses a malformed one", () => {
    let directory: unknown = {
      people: [
        {
          id: "p-ann",
          email: "ann@x.test",
          displayName: "Ann",
          orgRole: "member",
          status: "active",
        },
      ],
      channels: [
        { id: "c-1", groupId: "general", name: "General", kind: "public", archivedAt: null },
      ],
    };
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, (method) =>
        method === "teamrelay.compliance.directory"
          ? { status: 200, body: { result: directory } }
          : { status: 200, body: { result: true } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      yield* relay.admin({ _tag: "startComplianceSession", idToken: "step-up" }, "client-a");
      const read = yield* relay.complianceDirectory("client-a");
      expect(read.people.map((p) => p.displayName)).toEqual(["Ann"]);
      expect(read.channels.map((c) => c.groupId)).toEqual(["general"]);
      expect(seen.map((s) => [s.method, s.params])).toEqual([
        ["teamrelay.compliance.startsession", ["step-up"]],
        ["teamrelay.compliance.directory", []],
      ]);
      directory = { people: [{ id: "p-ann" }], channels: [] };
      expect(yield* Effect.flip(relay.complianceDirectory("client-a"))).toMatchObject({
        reason: "failed",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "returns holds, history, search results and exports, and passes an export refusal through",
    () => {
      const seen: Seen[] = [];
      const hold = {
        id: "h1",
        version: 1,
        caseId: "C-1",
        name: "",
        custodians: ["p1"],
        channels: [],
        query: null,
        from: null,
        to: null,
        status: "active",
        createdBy: "p-bob",
        createdAt: "2026-12-04T00:00:00Z",
      };
      const found = {
        event: {
          id: "e1",
          pubkey: "b".repeat(64),
          created_at: 1,
          kind: 9,
          tags: [["h", "c1"]],
          content: "hi",
          sig: "s",
        },
        receivedAt: "2026-12-04T00:00:00Z",
        hiddenAt: null,
        supersededBy: null,
        channel: { id: "c1", groupId: "c1", kind: "public" },
      };
      let exportsOn = true;
      const { layer } = layerFor(
        { teamRelayUrl: RELAY },
        fakeRelay(seen, (method) => {
          switch (method) {
            case "teamrelay.compliance.listholds":
              return { status: 200, body: { result: [hold] } };
            case "teamrelay.compliance.holdhistory":
              return {
                status: 200,
                body: { result: [hold, { ...hold, version: 2, status: "released" }] },
              };
            case "teamrelay.compliance.search":
              return { status: 200, body: { result: [found] } };
            case "teamrelay.compliance.export":
              return exportsOn
                ? {
                    status: 200,
                    body: {
                      result: {
                        manifestSha256: "f".repeat(64),
                        events: 1,
                        files: { "events.jsonl": "e30K" },
                      },
                    },
                  }
                : { status: 403, body: { error: "exports are off (EDISCOVERY_EXPORT)" } };
            case "teamrelay.compliance.startsession":
              return { status: 200, body: { result: { sessionId: "s1" } } };
            default:
              return { status: 400, body: { error: "?" } };
          }
        }),
      );
      return Effect.gen(function* () {
        const relay = yield* TeamRelay.TeamRelay;
        yield* relay.admin({ _tag: "startComplianceSession", idToken: "step-up" }, "client-a");
        expect((yield* relay.holds("client-a")).map((h) => h.caseId)).toEqual(["C-1"]);
        const history = yield* relay.compliance({ _tag: "holdHistory", holdId: "h1" }, "client-a");
        expect(history._tag === "holdHistory" && history.versions.map((v) => v.status)).toEqual([
          "active",
          "released",
        ]);
        const filters = { custodians: ["p1"], kinds: [9], text: "hi" };
        const search = yield* relay.compliance({ _tag: "search", filters }, "client-a");
        expect(search._tag === "search" && search.events[0]?.event.content).toBe("hi");
        const bundle = yield* relay.compliance(
          { _tag: "export", caseId: "C-1", filters },
          "client-a",
        );
        expect(bundle._tag === "export" && bundle.export.manifestSha256).toBe("f".repeat(64));
        exportsOn = false;
        expect(
          yield* Effect.flip(
            relay.compliance({ _tag: "export", caseId: "C-1", filters }, "client-a"),
          ),
        ).toMatchObject({
          reason: "refused",
          status: 403,
          detail: "exports are off (EDISCOVERY_EXPORT)",
        });
        expect(seen.map((s) => [s.method, s.params])).toEqual([
          ["teamrelay.compliance.startsession", ["step-up"]],
          ["teamrelay.compliance.listholds", []],
          ["teamrelay.compliance.holdhistory", ["h1"]],
          ["teamrelay.compliance.search", [filters]],
          ["teamrelay.compliance.export", ["C-1", filters]],
          ["teamrelay.compliance.export", ["C-1", filters]],
        ]);
      }).pipe(Effect.provide(layer));
    },
  );
  it.effect("updates a hold only from the version the officer saw, and shows a newer one", () => {
    const seen: Seen[] = [];
    const v1 = {
      id: "h1",
      version: 1,
      caseId: "C-1",
      name: "",
      custodians: ["p1"],
      channels: [],
      query: null,
      from: null,
      to: null,
      status: "active",
      createdBy: "p-bob",
      createdAt: "2026-12-04T00:00:00Z",
    };
    let versions = [v1];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, (method) => {
        switch (method) {
          case "teamrelay.compliance.holdhistory":
            return { status: 200, body: { result: versions } };
          case "teamrelay.compliance.updatehold": {
            const next = { ...v1, version: versions.length + 1, custodians: ["p1", "p2"] };
            versions = [...versions, next];
            return { status: 200, body: { result: next } };
          }
          default:
            return { status: 200, body: { result: true } };
        }
      }),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      yield* relay.admin({ _tag: "startComplianceSession", idToken: "step-up" }, "client-a");
      const hold = { caseId: "C-1", custodians: ["p1", "p2"] };
      const updated = yield* relay.compliance(
        { _tag: "updateHold", holdId: "h1", expectedVersion: 1, hold },
        "client-a",
      );
      expect(updated._tag === "holdUpdated" && updated.hold.version).toBe(2);
      // Saved from version 1 again: version 2 is shown, and nothing is written.
      const stale = yield* relay.compliance(
        { _tag: "updateHold", holdId: "h1", expectedVersion: 1, hold },
        "client-a",
      );
      expect(stale._tag === "holdConflict" && stale.latestHold.version).toBe(2);
      expect(
        seen.filter((s) => s.method === "teamrelay.compliance.updatehold").map((s) => s.params),
      ).toEqual([["h1", hold]]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("narrows a search by conversation type and versions, and estimates it", () => {
    const seen: Seen[] = [];
    const found = (
      id: string,
      kind: number,
      channelKind: string | null,
      extra: { hiddenAt?: string; tags?: string[][] } = {},
    ) => ({
      event: {
        id,
        pubkey: "b".repeat(64),
        created_at: 1,
        kind,
        tags: extra.tags ?? [],
        content: "hello",
        sig: "s",
      },
      receivedAt: "2026-12-04T00:00:00Z",
      hiddenAt: extra.hiddenAt ?? null,
      supersededBy: null,
      channel: channelKind ? { id: `c-${id}`, groupId: `g-${id}`, kind: channelKind } : null,
    });
    const events = [
      found("pub", 9, "public", { tags: [["imeta", "url https://x", "size 2048"]] }),
      found("dm", 9, "dm"),
      found("gone", 9, "public", { hiddenAt: "2026-12-04T01:00:00Z" }),
      found("wrap", 1059, null),
    ];
    const { layer } = layerFor(
      { teamRelayUrl: RELAY },
      fakeRelay(seen, (method) =>
        method === "teamrelay.compliance.search"
          ? { status: 200, body: { result: events } }
          : { status: 200, body: { result: true } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      yield* relay.admin({ _tag: "startComplianceSession", idToken: "step-up" }, "client-a");
      const filters = { text: "hello" };
      const ids = (result: { _tag: string; events?: ReadonlyArray<{ event: { id: string } }> }) =>
        result.events?.map((item) => item.event.id);
      expect(
        ids(
          yield* relay.compliance(
            {
              _tag: "searchScope",
              scope: { filters, conversationTypes: ["public"], includeVersions: false },
            },
            "client-a",
          ),
        ),
      ).toEqual(["pub"]);
      // Leaving `includeVersions` out keeps deleted originals: it never drops evidence.
      expect(
        ids(
          yield* relay.compliance(
            { _tag: "searchScope", scope: { filters, conversationTypes: ["public"] } },
            "client-a",
          ),
        ),
      ).toEqual(["pub", "gone"]);
      const estimate = yield* relay.compliance(
        { _tag: "estimateScope", scope: { filters } },
        "client-a",
      );
      expect(estimate._tag === "estimateScope" && estimate.estimate).toEqual({
        summary:
          "4 messages, 1 file, about 2.0 KB. 1 confidential message is metadata only; the relay can't read them.",
        messages: 4,
        files: 1,
        bytes: 20 + 2048,
        confidentialMetadataOnly: 1,
      });
      expect(
        yield* Effect.flip(
          relay.compliance(
            { _tag: "searchScope", scope: { filters, actorTypes: ["bot"] } },
            "client-a",
          ),
        ),
      ).toMatchObject({ reason: "refused" });
      expect(
        seen.filter((s) => s.method === "teamrelay.compliance.search").map((s) => s.params),
      ).toEqual([
        [filters, 500],
        [filters, 500],
        [filters, 500],
      ]);
    }).pipe(Effect.provide(layer));
  });

  describe("TruSphere sign-in", () => {
    const TRUSPHERE = "https://trusphere.example.test";
    const RETURN = "http://127.0.0.1:4321/api/team-relay/trusphere-return";
    const loopback = listeningOn(NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 4321));
    const relayAnswering = (seen: Seen[]) =>
      fakeRelay(seen, (method) =>
        method === "auth/google"
          ? { status: 200, body: { result: { personId: "p-bob" } } }
          : { status: 200, body: { result: BOB } },
      );
    const startedState = (url: string) => new URL(url).searchParams.get("state") ?? "";

    it.effect(
      "opens TruSphere's start page with the key's bind nonce, a state and this server's loopback callback",
      () => {
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: `${TRUSPHERE}/` },
          relayAnswering([]),
          loopback,
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          const { url } = yield* relay.startTruSphereSignIn({});
          const status = yield* relay.status;
          const start = new URL(url);
          expect(`${start.origin}${start.pathname}`).toBe(`${TRUSPHERE}/api/v1/auth/relay/start`);
          expect(start.searchParams.get("nonce")).toBe(
            bytesToHex(sha256(new TextEncoder().encode(`team-relay-bind:${status.pubkey}`))),
          );
          expect(start.searchParams.get("nonce")).toBe(status.googleNonces?.bind);
          expect(start.searchParams.get("state")).toMatch(/^[0-9a-f]{64}$/);
          expect(start.searchParams.get("return")).toBe(RETURN);
          const again = yield* relay.startTruSphereSignIn({});
          expect(startedState(again.url)).not.toBe(startedState(url));
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "needs an https TruSphere URL (http only on this machine) and a loopback listener",
      () =>
        Effect.gen(function* () {
          const reasonFor = (
            truSphereUrl: string,
            server: Layer.Layer<never> | Layer.Layer<HttpServer.HttpServer> = loopback,
          ) => {
            const { layer } = layerFor(
              { teamRelayUrl: RELAY, teamRelayTruSphereUrl: truSphereUrl },
              relayAnswering([]),
              server,
            );
            return Effect.gen(function* () {
              const relay = yield* TeamRelay.TeamRelay;
              const result = yield* Effect.result(relay.startTruSphereSignIn({}));
              return result._tag === "Success" ? "ok" : result.failure.reason;
            }).pipe(Effect.provide(layer));
          };
          expect(yield* reasonFor("")).toBe("not-configured");
          expect(yield* reasonFor("http://trusphere.example.test")).toBe("failed");
          expect(yield* reasonFor("ftp://trusphere.example.test")).toBe("failed");
          expect(yield* reasonFor("not a url")).toBe("failed");
          expect(yield* reasonFor("https://user:pw@trusphere.example.test")).toBe("failed");
          expect(yield* reasonFor("https://trusphere.example.test?x=1")).toBe("failed");
          expect(yield* reasonFor("http://localhost:3000")).toBe("ok");
          expect(yield* reasonFor("http://127.0.0.1:3000")).toBe("ok");
          expect(yield* reasonFor(TRUSPHERE)).toBe("ok");
          // A browser on this machine can only return to a listener it reaches on loopback.
          expect(yield* reasonFor(TRUSPHERE, Layer.empty)).toBe("failed");
          expect(
            yield* reasonFor(
              TRUSPHERE,
              listeningOn(NetAddress.inetAddressFromIpStringUnsafe("192.168.1.5", 4321)),
            ),
          ).toBe("failed");
          expect(
            yield* reasonFor(
              TRUSPHERE,
              listeningOn(NetAddress.inetAddressFromIpStringUnsafe("0.0.0.0", 4321)),
            ),
          ).toBe("ok");
        }),
    );

    it.effect("binds with the token TruSphere returns, once per state", () => {
      const seen: Seen[] = [];
      const { layer } = layerFor(
        { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
        relayAnswering(seen),
        loopback,
      );
      return Effect.gen(function* () {
        const relay = yield* TeamRelay.TeamRelay;
        const { url } = yield* relay.startTruSphereSignIn({});
        const state = startedState(url);
        yield* relay.finishTruSphereSignIn({ state, idToken: "id-token-1" });
        expect(seen.map((s) => [s.url, s.method, s.params])).toEqual([
          [GOOGLE, "auth/google", ["id-token-1"]],
        ]);
        const replay = yield* Effect.flip(
          relay.finishTruSphereSignIn({ state, idToken: "id-token-1" }),
        );
        expect(replay).toMatchObject({ reason: "refused" });
        expect(seen).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "refuses an unknown or expired state, and shows TruSphere's error without binding",
      () => {
        const seen: Seen[] = [];
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          relayAnswering(seen),
          loopback,
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          expect(
            yield* Effect.flip(
              relay.finishTruSphereSignIn({ state: "f".repeat(64), idToken: "id-token" }),
            ),
          ).toMatchObject({ reason: "refused" });

          const expired = startedState((yield* relay.startTruSphereSignIn({})).url);
          yield* TestClock.adjust("10 minutes");
          expect(
            yield* Effect.flip(
              relay.finishTruSphereSignIn({ state: expired, idToken: "id-token" }),
            ),
          ).toMatchObject({ reason: "refused" });

          const denied = startedState((yield* relay.startTruSphereSignIn({})).url);
          const error = yield* Effect.flip(
            relay.finishTruSphereSignIn({ state: denied, error: "access_denied" }),
          );
          expect(error).toMatchObject({ reason: "refused" });
          expect(error.detail).toContain("access_denied");
          // The error used the state up; a token for it afterwards is refused too.
          expect(
            yield* Effect.flip(relay.finishTruSphereSignIn({ state: denied, idToken: "id-token" })),
          ).toMatchObject({ reason: "refused" });
          expect(seen).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("refuses a sign-in started before the key was replaced", () => {
      const seen: Seen[] = [];
      const { layer } = layerFor(
        { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
        relayAnswering(seen),
        loopback,
      );
      return Effect.gen(function* () {
        const relay = yield* TeamRelay.TeamRelay;
        const state = startedState((yield* relay.startTruSphereSignIn({})).url);
        yield* relay.rotateKey;
        seen.length = 0;
        expect(
          yield* Effect.flip(relay.finishTruSphereSignIn({ state, idToken: "id-token" })),
        ).toMatchObject({ reason: "refused" });
        expect(seen).toEqual([]);
      }).pipe(Effect.provide(layer));
    });

    describe("connecting to TruSphere while signed in", () => {
      const fakeBinding = (outcome: KevBinding.KevBindOutcome, tokens: Array<string>) =>
        Layer.mock(KevBinding.KevBinding)({
          bind: (idToken) => Effect.sync(() => (tokens.push(idToken), outcome)),
          status: Effect.succeed({
            state: outcome._tag === "bound" ? "bound" : "not-bound",
            expiresAt: outcome._tag === "bound" ? outcome.expiresAt : null,
            lastFailure: outcome._tag === "failed" ? outcome.failure : null,
          }),
        });

      it.effect("binds TruSphere only, without signing in to the relay again", () => {
        const seen: Seen[] = [];
        const tokens: Array<string> = [];
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          relayAnswering(seen),
          loopback,
          fakeBinding({ _tag: "bound", expiresAt: 1_000 }, tokens),
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          const { url } = yield* relay.startTruSphereSignIn({ truSphereOnly: true });
          yield* relay.finishTruSphereSignIn({ state: startedState(url), idToken: "id-token-k" });
          expect(tokens).toEqual(["id-token-k"]);
          expect(seen.filter((s) => s.url === GOOGLE)).toEqual([]);
          expect((yield* relay.status).truSphereBinding).toEqual({
            state: "bound",
            expiresAt: 1_000,
            lastFailure: null,
          });
        }).pipe(Effect.provide(layer));
      });

      it.effect("says why TruSphere didn't connect; a relay sign-in still succeeds", () => {
        const seen: Seen[] = [];
        const tokens: Array<string> = [];
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          relayAnswering(seen),
          loopback,
          fakeBinding(
            {
              _tag: "failed",
              failure: { reason: "refused", status: 403, code: "KEV_ID_TOKEN_INVALID" },
            },
            tokens,
          ),
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          const only = yield* relay.startTruSphereSignIn({ truSphereOnly: true });
          const error = yield* Effect.flip(
            relay.finishTruSphereSignIn({ state: startedState(only.url), idToken: "id-token-k" }),
          );
          expect(error).toMatchObject({ reason: "refused" });
          expect(error.detail).toContain("KEV_ID_TOKEN_INVALID");

          const both = yield* relay.startTruSphereSignIn({});
          yield* relay.finishTruSphereSignIn({ state: startedState(both.url), idToken: "id-2" });
          expect(seen.filter((s) => s.url === GOOGLE)).toHaveLength(1);
          expect(tokens).toEqual(["id-token-k", "id-2"]);
          expect((yield* relay.status).truSphereBinding?.lastFailure).toMatchObject({
            reason: "refused",
            code: "KEV_ID_TOKEN_INVALID",
          });
        }).pipe(Effect.provide(layer));
      });
    });

    describe("relay trust", () => {
      const ATTESTATION = { kind: 27241, id: "a".repeat(64) };
      const KEV_OFF = {
        _tag: "failed",
        failure: { reason: "refused", status: 503, code: "KEV_PROXY_DISABLED" },
      } as const;
      interface Trust {
        needs: boolean;
        reply: () => KevBinding.KevBindOutcome;
        readonly outcomes: Array<KevBinding.KevBindOutcome>;
        /** What each `bindRelay` was told to bind only if: the generation, or undefined. */
        readonly onlyIf: Array<number | undefined>;
      }
      /** The binding's generation as `needsRelayBind` judges it due. */
      const JUDGED_AT = 41;
      const trust = (
        reply: () => KevBinding.KevBindOutcome = () => ({
          _tag: "bound",
          expiresAt: 7 * 86_400_000,
        }),
      ): Trust => ({ needs: true, reply, outcomes: [], onlyIf: [] });
      /** The binding as KevBinding keeps it: attests for TruSphere's origin, then binds. */
      const trustBinding = (state: Trust) =>
        Layer.mock(KevBinding.KevBinding)({
          bind: () => Effect.succeed(KEV_OFF),
          needsRelayBind: Effect.sync(() => (state.needs ? Option.some(JUDGED_AT) : Option.none())),
          bindRelay: (attest, onlyIf) =>
            Effect.sync(() => void state.onlyIf.push(onlyIf)).pipe(
              Effect.andThen(attest(TRUSPHERE)),
              Effect.map((attestation): KevBinding.KevBindOutcome => {
                expect(attestation).toEqual(ATTESTATION);
                return state.reply();
              }),
              Effect.catch((failure) =>
                Effect.succeed<KevBinding.KevBindOutcome>({ _tag: "failed", failure }),
              ),
              Effect.tap((outcome) =>
                Effect.sync(() => {
                  state.outcomes.push(outcome);
                  if (outcome._tag === "bound") state.needs = false;
                }),
              ),
            ),
          status: Effect.succeed({ state: "not-bound", expiresAt: null, lastFailure: null }),
        });
      const attesting = (
        seen: Seen[],
        attest: () => { status: number; body: unknown } = () => ({
          status: 200,
          body: { result: ATTESTATION },
        }),
      ) =>
        fakeRelay(seen, (method) =>
          method === "teamrelay.attest"
            ? attest()
            : method === "auth/google"
              ? { status: 200, body: { result: { personId: "p-bob" } } }
              : { status: 200, body: { result: BOB } },
        );
      const attests = (seen: Seen[]) => seen.filter((s) => s.method === "teamrelay.attest");

      it.effect("asks the relay to vouch after a relay sign-in TruSphere didn't bind", () => {
        const seen: Seen[] = [];
        const state = trust();
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          attesting(seen),
          loopback,
          trustBinding(state),
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          const { url } = yield* relay.startTruSphereSignIn({});
          expect(
            yield* relay.finishTruSphereSignIn({ state: startedState(url), idToken: "t" }),
          ).toBe("relay");
          expect(attests(seen).map((s) => s.params)).toEqual([[TRUSPHERE]]);
          expect(state.outcomes).toEqual([{ _tag: "bound", expiresAt: 7 * 86_400_000 }]);
        }).pipe(Effect.provide(layer));
      });

      it.effect("binds at startup, then backs off 10 minutes after a failure unless asked", () => {
        const seen: Seen[] = [];
        const state = trust(() => ({
          _tag: "failed",
          failure: { reason: "refused", status: 403, code: "RELAY_TRUST_NO_USER" },
        }));
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          attesting(seen),
          loopback,
          trustBinding(state),
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          yield* TestClock.adjust("1 millis");
          expect(attests(seen)).toHaveLength(1);
          yield* TestClock.adjust("9 minutes");
          expect(attests(seen)).toHaveLength(1);
          yield* TestClock.adjust("1 minute");
          expect(attests(seen)).toHaveLength(2);

          // Connect is a click: it tries now, and says why it didn't connect.
          const error = yield* Effect.flip(relay.connectTruSphere);
          expect(error.detail).toContain("RELAY_TRUST_NO_USER");
          expect(attests(seen)).toHaveLength(3);

          state.reply = () => ({ _tag: "bound", expiresAt: 7 * 86_400_000 });
          expect(yield* relay.connectTruSphere).toEqual({ connected: true });
          yield* TestClock.adjust("1 hour");
          expect(attests(seen)).toHaveLength(4);

          // A binding that needs renewing is picked up by the next check.
          state.needs = true;
          yield* TestClock.adjust("10 minutes");
          expect(attests(seen)).toHaveLength(5);
          // Automatic binds are conditional on the generation judged; a click binds as it is.
          expect(state.onlyIf).toEqual([JUDGED_AT, JUDGED_AT, undefined, undefined, JUDGED_AT]);
        }).pipe(Effect.provide(TeamRelay.layerRelayTrustRenewal.pipe(Layer.provideMerge(layer))));
      });

      it.effect(
        "doesn't ask the relay at startup while the binding is good or Messaging is off",
        () => {
          const seen: Seen[] = [];
          const state = trust();
          state.needs = false;
          const on = layerFor(
            { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
            attesting(seen),
            loopback,
            trustBinding(state),
          );
          const off = layerFor(
            { teamRelayUrl: "", teamRelayTruSphereUrl: TRUSPHERE },
            attesting(seen),
            loopback,
            trustBinding(trust()),
          );
          return Effect.gen(function* () {
            yield* TestClock.adjust("1 hour").pipe(
              Effect.provide(TeamRelay.layerRelayTrustRenewal.pipe(Layer.provideMerge(on.layer))),
            );
            yield* TestClock.adjust("1 hour").pipe(
              Effect.provide(TeamRelay.layerRelayTrustRenewal.pipe(Layer.provideMerge(off.layer))),
            );
            expect(attests(seen)).toEqual([]);
          });
        },
      );

      it.effect("falls back to Google sign-in on each fallback code, and only those", () =>
        Effect.gen(function* () {
          const connectWith = (
            attest: () => { status: number; body: unknown },
            reply?: () => KevBinding.KevBindOutcome,
          ) => {
            const state = trust(reply);
            const { layer } = layerFor(
              { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
              attesting([], attest),
              loopback,
              trustBinding(state),
            );
            return Effect.gen(function* () {
              const relay = yield* TeamRelay.TeamRelay;
              const result = yield* relay.connectTruSphere.pipe(Effect.result);
              return { result, outcomes: state.outcomes };
            }).pipe(Effect.provide(layer));
          };
          for (const code of [
            "ATTEST_GUEST",
            "ATTEST_NOT_PERSON",
            "ATTEST_INACTIVE",
            "ATTEST_UNKNOWN_KEY",
            "ATTEST_AUDIENCE_REFUSED",
          ]) {
            const { result, outcomes } = yield* connectWith(() => ({
              status: 403,
              body: { error: `${code}: not for this key` },
            }));
            expect(result).toMatchObject({ _tag: "Success", success: { connected: false } });
            expect(outcomes).toEqual([
              { _tag: "failed", failure: { reason: "refused", status: 403, code, step: "relay" } },
            ]);
          }
          for (const code of ["RELAY_TRUST_DISABLED", "RELAY_TRUST_NOT_CONFIGURED"]) {
            const { result } = yield* connectWith(
              () => ({ status: 200, body: { result: ATTESTATION } }),
              () => ({ _tag: "failed", failure: { reason: "refused", status: 503, code } }),
            );
            expect(result).toMatchObject({ _tag: "Success", success: { connected: false } });
          }
          for (const code of ["RELAY_TRUST_EXPIRED", "RELAY_TRUST_KEY_MISMATCH"]) {
            const { result } = yield* connectWith(
              () => ({ status: 200, body: { result: ATTESTATION } }),
              () => ({ _tag: "failed", failure: { reason: "refused", status: 401, code } }),
            );
            expect(result._tag).toBe("Failure");
            if (result._tag === "Failure") expect(result.failure.detail).toContain(code);
          }
          const ok = yield* connectWith(() => ({ status: 200, body: { result: ATTESTATION } }));
          expect(ok.result).toMatchObject({ _tag: "Success", success: { connected: true } });
        }),
      );

      it.effect(
        "an automatic renewal stalled on its read gives up in its bound, so Connect goes on",
        () =>
          Effect.gen(function* () {
            const asked = yield* Deferred.make<void>();
            const { layer } = layerFor(
              { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
              attesting([]),
              loopback,
              Layer.mock(KevBinding.KevBinding)({
                needsRelayBind: Deferred.succeed(asked, undefined).pipe(
                  Effect.andThen(Effect.never),
                ),
                bindRelay: (attest) =>
                  attest(TRUSPHERE).pipe(
                    Effect.as<KevBinding.KevBindOutcome>({ _tag: "bound", expiresAt: 1 }),
                    Effect.catch((failure) =>
                      Effect.succeed<KevBinding.KevBindOutcome>({ _tag: "failed", failure }),
                    ),
                  ),
                status: Effect.succeed({ state: "not-bound", expiresAt: null, lastFailure: null }),
              }),
            );
            yield* Effect.gen(function* () {
              const relay = yield* TeamRelay.TeamRelay;
              yield* Effect.forkChild(relay.renewTruSphereRelayTrust);
              yield* Deferred.await(asked);
              const connecting = yield* Effect.forkChild(relay.connectTruSphere);
              yield* TestClock.adjust("45 seconds");
              const connected = yield* TestClock.withLive(
                Effect.timeoutOption(Fiber.join(connecting), "10 seconds"),
              );
              expect(connected, "Connect waited behind the stalled renewal").toEqual(
                Option.some({ connected: true }),
              );
            }).pipe(Effect.provide(layer));
          }),
      );

      it.effect("names a TruSphere-only sign-in apart from a relay sign-in", () => {
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          attesting([]),
          loopback,
          trustBinding(trust()),
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          const only = yield* relay.startTruSphereSignIn({ truSphereOnly: true });
          const both = yield* relay.startTruSphereSignIn({});
          expect(yield* relay.truSphereSignInKind(startedState(only.url))).toBe("trusphere");
          expect(yield* relay.truSphereSignInKind(startedState(both.url))).toBe("relay");
          expect(yield* relay.truSphereSignInKind("f".repeat(64))).toBeNull();
        }).pipe(Effect.provide(layer));
      });
    });

    describe("from another computer (https_code)", () => {
      const CLIENT = "client-session-0001";
      const environment = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-remote")),
      });
      /** TruSphere's exchange and cancel endpoints in front of the fake relay. */
      const withTruSphere = (
        relay: Layer.Layer<HttpClient.HttpClient>,
        exchanges: Array<unknown>,
        exchange: (body: { code: string }) => { status: number; body: unknown },
      ) =>
        Layer.effect(
          HttpClient.HttpClient,
          Effect.gen(function* () {
            const inner = yield* HttpClient.HttpClient;
            return HttpClient.make((request) => {
              if (!request.url.startsWith(TRUSPHERE)) return inner.execute(request);
              const body =
                request.body._tag === "Uint8Array"
                  ? JSON.parse(new TextDecoder().decode(request.body.body))
                  : {};
              exchanges.push({ path: new URL(request.url).pathname, body });
              const reply = request.url.endsWith("/exchange")
                ? exchange(body)
                : { status: 204, body: null };
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  reply.status === 204
                    ? new Response(null, { status: 204 })
                    : Response.json(reply.body, { status: reply.status }),
                ),
              );
            });
          }),
        ).pipe(Layer.provide(relay));
      const signedIn = {
        status: 200,
        body: {
          purpose: "bind",
          idToken: "id-token-remote",
          claims: {
            personId: "p-bob",
            email: "bob@x.test",
            displayName: "Bob",
            department: "Engineering",
            roles: [],
            botMaker: true,
          },
        },
      };

      it.effect("binds with the code TruSphere's page showed, once, for that client only", () => {
        const seen: Seen[] = [];
        const exchanges: Array<unknown> = [];
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          withTruSphere(relayAnswering(seen), exchanges, () => signedIn),
          environment,
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          const started = yield* relay.startTruSphereSignIn({
            transport: "https_code",
            clientSessionId: CLIENT,
          });
          const start = new URL(started.url);
          const status = yield* relay.status;
          expect(Object.fromEntries(start.searchParams)).toEqual({
            purpose: "bind",
            transport: "https_code",
            envId: "env-remote",
            pubkey: status.pubkey,
            clientSessionId: CLIENT,
            state: started.state,
          });
          const state = started.state ?? "";
          // Another client can't redeem it, and trying doesn't use it up.
          expect(
            yield* Effect.flip(
              relay.completeTruSphereSignIn({
                state,
                code: "c1",
                clientSessionId: "someone-else-0001",
              }),
            ),
          ).toMatchObject({ reason: "refused" });
          const done = yield* relay.completeTruSphereSignIn({
            state,
            code: "c1",
            clientSessionId: CLIENT,
          });
          expect(done.claims?.botMaker).toBe(true);
          expect(exchanges).toEqual([
            {
              path: "/api/v1/auth/relay/exchange",
              body: { code: "c1", state, clientSessionId: CLIENT },
            },
          ]);
          expect(seen.filter((s) => s.url === GOOGLE).map((s) => [s.method, s.params])).toEqual([
            ["auth/google", ["id-token-remote"]],
          ]);
          expect(
            yield* Effect.flip(
              relay.completeTruSphereSignIn({ state, code: "c1", clientSessionId: CLIENT }),
            ),
          ).toMatchObject({ reason: "refused" });
          // The loopback callback never takes a remote sign-in's state.
          const other = yield* relay.startTruSphereSignIn({
            transport: "https_code",
            clientSessionId: CLIENT,
          });
          expect(
            yield* Effect.flip(
              relay.finishTruSphereSignIn({ state: other.state ?? "", idToken: "x" }),
            ),
          ).toMatchObject({ reason: "refused" });
        }).pipe(Effect.provide(layer));
      });

      it.effect("refuses a code after Cancel, and tells TruSphere to forget it", () => {
        const seen: Seen[] = [];
        const exchanges: Array<unknown> = [];
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          withTruSphere(relayAnswering(seen), exchanges, () => signedIn),
          environment,
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          const { state = "" } = yield* relay.startTruSphereSignIn({
            transport: "https_code",
            clientSessionId: CLIENT,
          });
          yield* relay.cancelTruSphereSignIn({ state, clientSessionId: CLIENT });
          expect(
            yield* Effect.flip(
              relay.completeTruSphereSignIn({ state, code: "late", clientSessionId: CLIENT }),
            ),
          ).toMatchObject({ reason: "refused" });
          expect(exchanges).toEqual([
            { path: "/api/v1/auth/relay/cancel", body: { state, clientSessionId: CLIENT } },
          ]);
          expect(seen).toEqual([]);
        }).pipe(Effect.provide(layer));
      });

      it.effect("says plainly when TruSphere has no code exchange yet", () => {
        const seen: Seen[] = [];
        const { layer } = layerFor(
          { teamRelayUrl: RELAY, teamRelayTruSphereUrl: TRUSPHERE },
          withTruSphere(relayAnswering(seen), [], () => ({ status: 404, body: {} })),
          environment,
        );
        return Effect.gen(function* () {
          const relay = yield* TeamRelay.TeamRelay;
          const { state = "" } = yield* relay.startTruSphereSignIn({
            transport: "https_code",
            clientSessionId: CLIENT,
          });
          const error = yield* Effect.flip(
            relay.completeTruSphereSignIn({ state, code: "c1", clientSessionId: CLIENT }),
          );
          expect(error).toMatchObject({ reason: "refused", status: 404 });
          expect(error.detail).toContain("another computer");
          expect(seen).toEqual([]);
        }).pipe(Effect.provide(layer));
      });
    });
  });
});
