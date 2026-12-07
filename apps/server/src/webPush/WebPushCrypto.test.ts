// @effect-diagnostics nodeBuiltinImport:off -- Web Push needs raw ECDH, HKDF and AES-GCM.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";

import {
  encryptWebPushPayload,
  vapidAuthorization,
  vapidKeyPairFromPrivateKey,
} from "./WebPushCrypto.ts";

const b64 = (value: string) => Buffer.from(value.replaceAll(/\s/g, ""), "base64url");

it("encrypts RFC 8291 Appendix A's example to its exact message", () => {
  const body = encryptWebPushPayload({
    plaintext: Buffer.from("When I grow up, I want to be a watermelon"),
    userAgentPublicKey: b64(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    ),
    authSecret: b64("BTBZMqHH6r4Tts7J_aSIgg"),
    salt: b64("DGv6ra1nlYgDCS1FRnbzlw"),
    applicationServerPrivateKey: b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
  });
  assert.strictEqual(
    body.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

it("signs a VAPID token for the endpoint's origin that the public key verifies", () => {
  const keys = vapidKeyPairFromPrivateKey(NodeCrypto.randomBytes(32));
  const header = vapidAuthorization({
    keys,
    endpoint: "https://fcm.googleapis.com/fcm/send/abc:def",
    subject: "https://example.test",
    nowSeconds: 1_000,
  });
  const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
  assert.isNotNull(match);
  const [, head, payload, signature, k] = match!;
  assert.deepStrictEqual(JSON.parse(b64(head!).toString()), { typ: "JWT", alg: "ES256" });
  assert.deepStrictEqual(JSON.parse(b64(payload!).toString()), {
    aud: "https://fcm.googleapis.com",
    exp: 1_000 + 12 * 60 * 60,
    sub: "https://example.test",
  });
  assert.strictEqual(k, keys.publicKey.toString("base64url"));
  assert.strictEqual(b64(signature!).length, 64);
  const publicKey = NodeCrypto.createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: keys.publicKey.subarray(1, 33).toString("base64url"),
      y: keys.publicKey.subarray(33).toString("base64url"),
    },
    format: "jwk",
  });
  assert.isTrue(
    NodeCrypto.verify(
      "sha256",
      Buffer.from(`${head}.${payload}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      b64(signature!),
    ),
  );
});
