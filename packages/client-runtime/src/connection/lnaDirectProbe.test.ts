import { EnvironmentId } from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import { describe, expect, it } from "@effect/vitest";

import {
  buildEnvironmentIdentityChallengeMessage,
  type LnaPermissionsLike,
  type LnaRequestInit,
  probeLnaDirectCandidates,
  probeLnaDirectEndpoint,
} from "./lnaDirectProbe.ts";

function toPem(label: string, der: ArrayBuffer): string {
  const bytes = new Uint8Array(der);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  const b64 = globalThis.btoa(bin);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

async function generateEd25519Pair() {
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return {
    privateKey: kp.privateKey,
    publicKeyPem: toPem(
      "PUBLIC KEY",
      await globalThis.crypto.subtle.exportKey("spki", kp.publicKey),
    ),
  };
}

async function signProof(input: {
  readonly privateKey: CryptoKey;
  readonly challenge: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly issuedAt: string;
}) {
  const msg = buildEnvironmentIdentityChallengeMessage(input);
  const sig = await globalThis.crypto.subtle.sign(
    { name: "Ed25519" },
    input.privateKey,
    msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength) as ArrayBuffer,
  );
  return Base64Url.encode(new Uint8Array(sig));
}

describe("lnaDirectProbe", () => {
  it("queries granular local-network / loopback-network permissions, passes targetAddressSpace, and verifies Ed25519 host identity proof", async () => {
    const keys = await generateEd25519Pair();
    const envId = EnvironmentId.make("env-lna-1");
    const queriedNames: Array<string> = [];
    const fetchCalls: Array<{ readonly url: string; readonly init?: LnaRequestInit }> = [];
    const permissions: LnaPermissionsLike = {
      query: async ({ name }) => {
        queriedNames.push(name);
        if (name === "local-network-access") {
          throw new TypeError("Deprecated permission name must never be queried");
        }
        return { state: "granted" };
      },
    };

    const nowMs = Date.UTC(2026, 10, 29, 12, 0, 0);
    const issuedAt = "2026-11-29T12:00:00.000Z";

    const fetchFn = async (url: string, init?: LnaRequestInit) => {
      fetchCalls.push({ url, ...(init ? { init } : {}) });
      const challenge = new URL(url).searchParams.get("challenge")!;
      const signature = await signProof({
        privateKey: keys.privateKey,
        challenge,
        environmentId: envId,
        environmentPublicKey: keys.publicKeyPem,
        issuedAt,
      });
      return Response.json({
        environmentId: envId,
        label: "LAN Host",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.1.0",
        capabilities: { repositoryIdentity: true },
        identityProof: {
          challenge,
          environmentId: envId,
          environmentPublicKey: keys.publicKeyPem,
          issuedAt,
          signature,
        },
      });
    };

    const lanResult = await probeLnaDirectEndpoint({
      origin: "http://192.168.1.42:3773",
      expectedEnvironmentId: envId,
      pinnedEnvironmentPublicKey: keys.publicKeyPem,
      nowMs,
      fetchFn,
      permissions,
    });
    expect(lanResult.ok).toBe(true);
    if (lanResult.ok) {
      expect(lanResult.addressSpace).toBe("local");
      expect(lanResult.origin).toBe("http://192.168.1.42:3773");
    }
    expect(queriedNames).toEqual(["local-network"]);
    expect(fetchCalls[0]?.init?.targetAddressSpace).toBe("local");

    const loopbackResult = await probeLnaDirectEndpoint({
      origin: "http://127.0.0.1:3773",
      expectedEnvironmentId: envId,
      pinnedEnvironmentPublicKey: keys.publicKeyPem,
      nowMs,
      fetchFn,
      permissions,
    });
    expect(loopbackResult.ok).toBe(true);
    expect(queriedNames).toEqual(["local-network", "loopback-network"]);
    expect(fetchCalls[1]?.init?.targetAddressSpace).toBe("loopback");
  });

  it("aborts immediately without fetching when granular LNA permission is denied, and tolerates unsupported permission queries", async () => {
    const keys = await generateEd25519Pair();
    let fetched = false;

    const denied = await probeLnaDirectEndpoint({
      origin: "http://10.0.0.5:3773",
      expectedEnvironmentId: "env-1",
      pinnedEnvironmentPublicKey: keys.publicKeyPem,
      permissions: { query: async () => ({ state: "denied" }) },
      fetchFn: async () => {
        fetched = true;
        return Response.json({});
      },
    });
    expect(denied).toEqual({
      ok: false,
      reason: "permission_denied",
      permissionName: "local-network",
    });
    expect(fetched).toBe(false);

    // Throwing Permissions API (e.g. Safari) falls back gracefully to fetch
    const unsupported = await probeLnaDirectEndpoint({
      origin: "http://10.0.0.5:3773",
      expectedEnvironmentId: "env-1",
      pinnedEnvironmentPublicKey: keys.publicKeyPem,
      permissions: {
        query: async () => {
          throw new TypeError("Unsupported permission name");
        },
      },
      fetchFn: async () => {
        fetched = true;
        return new Response(null, { status: 503 });
      },
    });
    expect(fetched).toBe(true);
    expect(unsupported).toEqual({ ok: false, reason: "http_error", status: 503 });
  });

  it("rejects MITM / wrong public key / tampered challenge / invalid signature", async () => {
    const hostKeys = await generateEd25519Pair();
    const attackerKeys = await generateEd25519Pair();
    const envId = EnvironmentId.make("env-lna-2");
    const nowMs = Date.UTC(2026, 10, 29, 12, 0, 0);
    const issuedAt = "2026-11-29T12:00:00.000Z";

    const attackerRes = await probeLnaDirectEndpoint({
      origin: "http://192.168.1.99:3773",
      expectedEnvironmentId: envId,
      pinnedEnvironmentPublicKey: hostKeys.publicKeyPem,
      nowMs,
      permissions: null,
      fetchFn: async (url) => {
        const challenge = new URL(url).searchParams.get("challenge")!;
        const signature = await signProof({
          privateKey: attackerKeys.privateKey,
          challenge,
          environmentId: envId,
          environmentPublicKey: attackerKeys.publicKeyPem,
          issuedAt,
        });
        return Response.json({
          environmentId: envId,
          label: "MITM",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.0",
          capabilities: { repositoryIdentity: true },
          identityProof: {
            challenge,
            environmentId: envId,
            environmentPublicKey: attackerKeys.publicKeyPem,
            issuedAt,
            signature,
          },
        });
      },
    });
    expect(attackerRes).toEqual({ ok: false, reason: "public_key_mismatch" });

    // Attacker replays host key PEM but signs with attacker private key -> invalid_signature
    const forgedSig = await probeLnaDirectEndpoint({
      origin: "http://192.168.1.99:3773",
      expectedEnvironmentId: envId,
      pinnedEnvironmentPublicKey: hostKeys.publicKeyPem,
      nowMs,
      permissions: null,
      fetchFn: async (url) => {
        const challenge = new URL(url).searchParams.get("challenge")!;
        const signature = await signProof({
          privateKey: attackerKeys.privateKey,
          challenge,
          environmentId: envId,
          environmentPublicKey: hostKeys.publicKeyPem,
          issuedAt,
        });
        return Response.json({
          environmentId: envId,
          label: "Forged",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.0",
          capabilities: { repositoryIdentity: true },
          identityProof: {
            challenge,
            environmentId: envId,
            environmentPublicKey: hostKeys.publicKeyPem,
            issuedAt,
            signature,
          },
        });
      },
    });
    expect(forgedSig).toEqual({ ok: false, reason: "invalid_signature" });

    // Candidate probing picks the verified HTTPS candidate when allowInsecureHttp is false
    const verifiedCandidate = await probeLnaDirectCandidates({
      candidates: ["http://192.168.1.99:3773", "https://192-168-1-99.lan.example:3773"],
      expectedEnvironmentId: envId,
      pinnedEnvironmentPublicKey: hostKeys.publicKeyPem,
      allowInsecureHttp: false,
      nowMs,
      permissions: null,
      fetchFn: async (url) => {
        const challenge = new URL(url).searchParams.get("challenge")!;
        const freshIssuedAt = issuedAt;
        const signature = await signProof({
          privateKey: hostKeys.privateKey,
          challenge,
          environmentId: envId,
          environmentPublicKey: hostKeys.publicKeyPem,
          issuedAt: freshIssuedAt,
        });
        return Response.json({
          environmentId: envId,
          label: "Verified HTTPS LAN",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.1.0",
          capabilities: { repositoryIdentity: true },
          identityProof: {
            challenge,
            environmentId: envId,
            environmentPublicKey: hostKeys.publicKeyPem,
            issuedAt: freshIssuedAt,
            signature,
          },
        });
      },
    });
    expect(verifiedCandidate?.origin).toBe("https://192-168-1-99.lan.example:3773");
  });
});
