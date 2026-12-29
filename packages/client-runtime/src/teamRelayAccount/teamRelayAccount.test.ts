import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { nostrPublicKey, teamRelayBindNonce } from "@t3tools/shared/nip98";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- hashes synchronously, independent of the code under test
import * as NodeCrypto from "node:crypto";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { TeamRelayAccount } from "./account.ts";
import { layerManagedRelay } from "./managedRelay.ts";
import { finishTruSphereSignIn, startTruSphereSignIn } from "./signIn.ts";

const RELAY = "https://relay.example.test";
const TRUSPHERE = "https://trusphere.example.test";
const RETURN = "trucode://auth/trusphere-return";
const sha256 = (value: string | Uint8Array) => NodeCrypto.createHash("sha256").update(value);

interface Seen {
  readonly url: string;
  readonly body: string;
  readonly pubkey: string;
}

/** Checks that the NIP-98 event covers this exact request (nip98.test.ts checks signatures). */
function signedServer(answer: (request: Seen) => Response) {
  const seen: Array<Seen> = [];
  const fetchFn = (async (input, init) => {
    const request = new Request(input, init);
    const body = await request.text();
    const header = request.headers.get("authorization") ?? "";
    const event = JSON.parse(Buffer.from(header.replace("Nostr ", ""), "base64").toString());
    const id = sha256(
      JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]),
    ).digest("hex");
    const tag = (name: string) => event.tags.find((entry: string[]) => entry[0] === name)?.[1];
    expect(event.id).toBe(id);
    expect(tag("u")).toBe(request.url);
    expect(tag("method")).toBe(request.method);
    expect(tag("payload")).toBe(body ? sha256(body).digest("hex") : undefined);
    const entry = { url: request.url, body, pubkey: event.pubkey };
    seen.push(entry);
    return answer(entry);
  }) satisfies typeof globalThis.fetch;
  const layer = Layer.mergeAll(
    RpcHttp.layerRemoteHttpClient(fetchFn),
    SecureRandom.layerWebCrypto,
    Digest.layerWebCrypto,
  );
  return { seen, layer };
}

const account = (byte: string, personId: string): TeamRelayAccount => ({
  secretKey: byte.repeat(64),
  personId,
  displayName: personId,
  relayUrl: RELAY,
});
const pubkeyOf = (value: TeamRelayAccount) =>
  nostrPublicKey(Result.getOrThrow(Hex.decode(value.secretKey)));

describe("TruSphere sign-in on the phone", () => {
  it.effect("binds a new key with a PKCE code, and no token reaches a URL", () => {
    const server = signedServer(({ url }) =>
      url.startsWith(TRUSPHERE)
        ? Response.json({
            success: true,
            data: { idToken: "google-id-token", claims: { displayName: "Pat Lee" } },
          })
        : Response.json({ personId: "person-1", orgRole: "member" }),
    );
    return Effect.gen(function* () {
      const { pending, authorizeUrl } = yield* startTruSphereSignIn({
        config: { relayUrl: RELAY, truSphereUrl: TRUSPHERE },
        returnUrl: RETURN,
      });
      const query = new URL(authorizeUrl).searchParams;
      const pubkey = query.get("pubkey")!;
      expect(query.get("nonce")).toBe(teamRelayBindNonce(pubkey));
      expect(query.get("code_challenge")).toBe(sha256(pending.codeVerifier).digest("base64url"));
      expect(authorizeUrl).not.toContain(pending.codeVerifier);

      const signedIn = yield* finishTruSphereSignIn({
        pending,
        link: `${RETURN}?code=one-time-code&state=${pending.state}`,
      });
      expect(signedIn).toMatchObject({ personId: "person-1", displayName: "Pat Lee" });
      expect(pubkeyOf(signedIn)).toBe(pubkey);
      expect(server.seen.map((entry) => entry.pubkey)).toEqual([pubkey, pubkey]);
      expect(JSON.parse(server.seen[0]!.body).code_verifier).toBe(pending.codeVerifier);
      expect(server.seen.map((entry) => entry.url)).toEqual([
        `${TRUSPHERE}/api/v1/auth/relay/exchange`,
        `${RELAY}/auth/google`,
      ]);
      expect(JSON.parse(server.seen[1]!.body)).toEqual({
        idToken: "google-id-token",
        client: "phone",
      });
      expect(JSON.stringify(signedIn)).not.toContain("google-id-token");
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("ignores a link from another sign-in or another place", () => {
    const server = signedServer(() => Response.json({}));
    return Effect.gen(function* () {
      const { pending } = yield* startTruSphereSignIn({
        config: { relayUrl: RELAY, truSphereUrl: TRUSPHERE },
        returnUrl: RETURN,
      });
      for (const link of [
        `${RETURN}?code=c&state=someone-elses`,
        `trucode://auth/other?code=c&state=${pending.state}`,
        "not a link",
      ]) {
        const error = yield* finishTruSphereSignIn({ pending, link }).pipe(Effect.flip);
        expect(error).toMatchObject({ reason: "wrong-link" });
      }
      const denied = yield* finishTruSphereSignIn({
        pending,
        link: `${RETURN}?error=access_denied&state=${pending.state}`,
      }).pipe(Effect.flip);
      expect(denied).toMatchObject({ reason: "cancelled" });
      expect(server.seen).toEqual([]);
    }).pipe(Effect.provide(server.layer));
  });
});

describe("Team Relay managed relay", () => {
  const environmentId = EnvironmentId.make("env-1");
  const base = (pubkey: string) => `${RELAY}/tunnel/e/route-${pubkey}/`;
  const layerSigner = Layer.succeed(
    ManagedRelay.ManagedRelayDpopSigner,
    ManagedRelay.ManagedRelayDpopSigner.of({
      thumbprint: Effect.succeed("phone-thumbprint"),
      createProof: () => Effect.succeed("proof"),
    }),
  );
  const input = { clerkToken: "", scopes: [], environmentId };

  it.effect("never serves one account's machines to the next", () => {
    const pat = account("1", "pat");
    const sam = account("2", "sam");
    let current: TeamRelayAccount | null = pat;
    const server = signedServer(({ pubkey }) =>
      Response.json({
        environments:
          pubkey === pubkeyOf(pat)
            ? [
                {
                  environmentId,
                  label: "Pat's Mac",
                  httpBaseUrl: base(pubkey),
                  online: true,
                  linkedAt: "2026-12-28T00:00:00.000Z",
                },
              ]
            : [],
      }),
    );
    return Effect.gen(function* () {
      const relay = yield* ManagedRelay.ManagedRelayClient;
      expect((yield* relay.listEnvironments(input)).map((entry) => entry.label)).toEqual([
        "Pat's Mac",
      ]);
      current = sam;
      expect(yield* relay.listEnvironments(input)).toEqual([]);
      expect(yield* relay.connectEnvironment(input).pipe(Effect.flip)).toMatchObject({
        status: 404,
      });
      current = null;
      expect(yield* relay.listEnvironments(input).pipe(Effect.flip)).toMatchObject({ status: 401 });
    }).pipe(
      Effect.provide(
        layerManagedRelay({
          relayUrl: RELAY,
          account: Effect.sync(() => current),
          onInactive: () => Effect.void,
        }).pipe(Layer.provide(layerSigner), Layer.provideMerge(server.layer)),
      ),
    );
  });

  it.effect("asks the machine itself for a credential, bound to the phone's proof key", () => {
    const pat = account("1", "pat");
    const server = signedServer(({ url, pubkey }) =>
      url.endsWith("/tunnel/environments")
        ? Response.json({
            environments: [
              {
                environmentId,
                label: "Pat's Mac",
                httpBaseUrl: base(pubkey),
                online: true,
                linkedAt: "2026-12-28T00:00:00.000Z",
              },
            ],
          })
        : Response.json({
            environmentId,
            credential: "one-use",
            expiresAt: "2026-12-28T00:02:00.000Z",
          }),
    );
    return Effect.gen(function* () {
      const relay = yield* ManagedRelay.ManagedRelayClient;
      const connected = yield* relay.connectEnvironment(input);
      const prefix = base(pubkeyOf(pat));
      expect(connected).toMatchObject({
        credential: "one-use",
        endpoint: { httpBaseUrl: prefix, wsBaseUrl: `${prefix.replace("https", "wss")}ws` },
      });
      expect(server.seen.at(-1)).toMatchObject({
        url: `${prefix}api/team-relay/connect`,
        body: JSON.stringify({ environmentId, clientProofKeyThumbprint: "phone-thumbprint" }),
      });
    }).pipe(
      Effect.provide(
        layerManagedRelay({
          relayUrl: RELAY,
          account: Effect.succeed(pat),
          onInactive: () => Effect.void,
        }).pipe(Layer.provide(layerSigner), Layer.provideMerge(server.layer)),
      ),
    );
  });

  it.effect("reports a revoked key, but not an outage", () => {
    const pat = account("1", "pat");
    const inactive: Array<string> = [];
    let answer = Response.json({ error: "busy" }, { status: 503 });
    const server = signedServer(() => answer);
    return Effect.gen(function* () {
      const relay = yield* ManagedRelay.ManagedRelayClient;
      yield* relay.listEnvironments(input).pipe(Effect.flip);
      expect(inactive).toEqual([]);
      answer = Response.json({ error: "revoked", code: "KEY_INACTIVE" }, { status: 403 });
      yield* relay.listEnvironments(input).pipe(Effect.flip);
      expect(inactive).toEqual(["pat"]);
    }).pipe(
      Effect.provide(
        layerManagedRelay({
          relayUrl: RELAY,
          account: Effect.succeed(pat),
          onInactive: (value) => Effect.sync(() => void inactive.push(value.personId)),
        }).pipe(Layer.provide(layerSigner), Layer.provideMerge(server.layer)),
      ),
    );
  });

  it.effect("forgets one of the caller's own environments and clears the list cache", () => {
    const pat = account("1", "pat");
    let present = true;
    const server = signedServer(({ url, pubkey }) => {
      if (url.endsWith(`/tunnel/environments/${environmentId}`)) {
        present = false;
        return Response.json({ forgotten: true });
      }
      return Response.json({
        environments: present
          ? [
              {
                environmentId,
                label: "Pat's Mac",
                httpBaseUrl: base(pubkey),
                online: true,
                linkedAt: "2026-12-28T00:00:00.000Z",
              },
            ]
          : [],
      });
    });
    return Effect.gen(function* () {
      const relay = yield* ManagedRelay.ManagedRelayClient;
      expect(yield* relay.listEnvironments(input)).toHaveLength(1);
      expect(yield* relay.unlinkEnvironment(input)).toEqual({ ok: true });
      expect(yield* relay.listEnvironments(input)).toEqual([]);
    }).pipe(
      Effect.provide(
        layerManagedRelay({
          relayUrl: RELAY,
          account: Effect.succeed(pat),
          onInactive: () => Effect.void,
        }).pipe(Layer.provide(layerSigner), Layer.provideMerge(server.layer)),
      ),
    );
  });

  it("keeps the tunnel prefix when building environment HTTP API URLs", () => {
    const prefix = `${RELAY}/tunnel/e/route-abc/`;
    const builder = RpcHttp.makeEnvironmentHttpApiUrlBuilder(prefix);
    expect(builder.metadata.descriptor()).toBe(`${prefix}.well-known/t3/environment`);
  });
});
