import { describe, expect, it } from "@effect/vitest";

import {
  computeEnvironmentSasCode,
  decodeEdgeMuxFrame,
  decompressPayload,
  EDGE_MUX_VERSION,
  EDGE_MUX_MAX_CHUNK_BYTES,
  EdgeE2eeSession,
  EdgeMuxFlags,
  EdgeMuxFrameType,
  encodeEdgeMuxFrame,
  maybeCompressPayload,
  packBatchPayloads,
  unpackBatchPayloads,
} from "./edgeMux.ts";

function toPem(label: string, der: ArrayBuffer): string {
  const bytes = new Uint8Array(der);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  const b64 = globalThis.btoa(bin);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

async function generateEd25519PemPair() {
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return {
    publicKeyPem: toPem(
      "PUBLIC KEY",
      await globalThis.crypto.subtle.exportKey("spki", kp.publicKey),
    ),
    privateKeyPem: toPem(
      "PRIVATE KEY",
      await globalThis.crypto.subtle.exportKey("pkcs8", kp.privateKey),
    ),
  };
}

describe("edgeMux codec & blind E2EE", () => {
  it("encodes and decodes binary mux frames and packed batches", async () => {
    const items = [
      new TextEncoder().encode('{"method":"ping","seq":1}'),
      new TextEncoder().encode('{"method":"delta","seq":2,"text":"' + "x".repeat(1500) + '"}'),
    ];
    const packed = packBatchPayloads(items);
    const { bytes, compressed } = await maybeCompressPayload(packed);
    expect(compressed).toBe(true);
    expect(bytes.byteLength).toBeLessThan(packed.byteLength);

    const wire = encodeEdgeMuxFrame({
      version: EDGE_MUX_VERSION,
      type: EdgeMuxFrameType.RPC_DATA,
      flags: EdgeMuxFlags.BATCHED_FRAMES | EdgeMuxFlags.COMPRESSED_DEFLATE_RAW,
      channelId: 42,
      seq: 7,
      payload: bytes,
    });
    const decoded = decodeEdgeMuxFrame(wire);
    expect(decoded.channelId).toBe(42);
    expect(decoded.seq).toBe(7);
    const restored = await decompressPayload(decoded.payload);
    const unpacked = unpackBatchPayloads(restored);
    expect(unpacked.length).toBe(2);
    expect(new TextDecoder().decode(unpacked[0])).toBe('{"method":"ping","seq":1}');
  });

  it("rejects incoming frames larger than the encoder limit", () => {
    const header = encodeEdgeMuxFrame({
      version: EDGE_MUX_VERSION,
      type: EdgeMuxFrameType.RPC_DATA,
      flags: EdgeMuxFlags.NONE,
      channelId: 1,
      seq: 0,
      payload: new Uint8Array(0),
    });
    const oversized = new Uint8Array(header.length + EDGE_MUX_MAX_CHUNK_BYTES * 4 + 1);
    oversized.set(header);
    expect(() => decodeEdgeMuxFrame(oversized)).toThrow(/hard limit/);
  });

  it("performs blind E2EE handshake, hides plaintext on wire, and rejects MITM/replay/tampering", async () => {
    const hostKeys = await generateEd25519PemPair();
    const attackerKeys = await generateEd25519PemPair();
    const envId = "env_01JTEST123";

    const clientHandshake = await EdgeE2eeSession.createClientHandshake({
      environmentId: envId,
      clientDpopThumbprint: "jkt-test-1",
    });
    const { ack, session: serverSession } = await EdgeE2eeSession.acceptClientHandshake({
      init: clientHandshake.init,
      environmentId: envId,
      environmentPrivateKeyPem: hostKeys.privateKeyPem,
    });

    // Wire input from pre-upgrade peers carries the previous suite identifier.
    const oldSuite = "e2ee_v1:p256-hkdf-aes256gcm";
    await expect(
      EdgeE2eeSession.acceptClientHandshake({
        init: { ...clientHandshake.init, suite: oldSuite as typeof clientHandshake.init.suite },
        environmentId: envId,
        environmentPrivateKeyPem: hostKeys.privateKeyPem,
      }),
    ).rejects.toThrow(/suite or environmentId mismatch/);
    await expect(
      clientHandshake.complete({
        ack: { ...ack, suite: oldSuite as typeof ack.suite },
        expectedEnvironmentPublicKeyPem: hostKeys.publicKeyPem,
      }),
    ).rejects.toThrow(/suite or environmentId mismatch/);

    // Wrong host public key (MITM) MUST fail
    await expect(
      clientHandshake.complete({
        ack,
        expectedEnvironmentPublicKeyPem: attackerKeys.publicKeyPem,
      }),
    ).rejects.toThrow(/signature verification failed/i);

    const clientSession = await clientHandshake.complete({
      ack,
      expectedEnvironmentPublicKeyPem: hostKeys.publicKeyPem,
    });

    await expect(
      clientHandshake.complete({ ack, expectedEnvironmentPublicKeyPem: hostKeys.publicKeyPem }),
    ).rejects.toThrow(/already completed/);

    const canary = "TOP_SECRET_USER_PROMPT_CANARY_9981";
    const encryptedFrame = await clientSession.encryptFrame(9, new TextEncoder().encode(canary));
    const wireBytes = encodeEdgeMuxFrame(encryptedFrame);
    // Relay DO only sees wireBytes; canary must NOT appear in ciphertext
    expect(new TextDecoder().decode(wireBytes)).not.toContain(canary);

    const decrypted = await serverSession.decryptFrame(decodeEdgeMuxFrame(wireBytes));
    expect(new TextDecoder().decode(decrypted)).toBe(canary);

    // Replaying exact same frame MUST fail
    await expect(serverSession.decryptFrame(decodeEdgeMuxFrame(wireBytes))).rejects.toThrow(
      /Replayed or out-of-order/i,
    );

    const fresh = await clientSession.encryptFrame(9, new Uint8Array([1]));
    const concurrent = await Promise.allSettled([
      serverSession.decryptFrame(fresh),
      serverSession.decryptFrame(fresh),
    ]);
    expect(concurrent.filter((result) => result.status === "fulfilled")).toHaveLength(1);

    // Tampering with ciphertext MUST fail
    const nextFrame = await serverSession.encryptFrame(9, new TextEncoder().encode("reply"));
    const tamperedPayload = new Uint8Array(nextFrame.payload);
    tamperedPayload[0] = (tamperedPayload[0] ?? 0) ^ 0x01;
    await expect(
      clientSession.decryptFrame({ ...nextFrame, payload: tamperedPayload }),
    ).rejects.toThrow();

    for (const flag of [EdgeMuxFlags.BATCHED_FRAMES, EdgeMuxFlags.COMPRESSED_DEFLATE_RAW]) {
      await expect(
        clientSession.decryptFrame({ ...nextFrame, flags: nextFrame.flags | flag }),
      ).rejects.toThrow();
    }
    await expect(
      clientSession.decryptFrame({ ...nextFrame, type: EdgeMuxFrameType.CHANNEL_CLOSE }),
    ).rejects.toThrow();
    expect(new TextDecoder().decode(await clientSession.decryptFrame(nextFrame))).toBe("reply");

    // 6-digit SAS code is deterministic
    const sas1 = await computeEnvironmentSasCode(hostKeys.publicKeyPem, "jkt-test-1");
    const sas2 = await computeEnvironmentSasCode(hostKeys.publicKeyPem, "jkt-test-1");
    expect(sas1).toMatch(/^\d{6}$/);
    expect(sas1).toBe(sas2);
  });
});
