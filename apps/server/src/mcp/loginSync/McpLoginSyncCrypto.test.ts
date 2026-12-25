import { assert, it } from "@effect/vitest";

import * as Crypto from "./McpLoginSyncCrypto.ts";

it("opens only with the same key and aad", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const other = crypto.getRandomValues(new Uint8Array(32));
  const aad = new TextEncoder().encode("cloudflare\0https://mcp.cloudflare.com");
  const sealed = Crypto.seal(key, new TextEncoder().encode("grant"), aad);
  assert.deepStrictEqual(Crypto.open(key, sealed, aad), new TextEncoder().encode("grant"));
  assert.strictEqual(Crypto.open(other, sealed, aad), undefined);
  assert.strictEqual(Crypto.open(key, sealed, new TextEncoder().encode("other")), undefined);
});

it("wraps the sync key to one environment", () => {
  const recipient = Crypto.generateWrapKeyPair();
  const stranger = Crypto.generateWrapKeyPair();
  const syncKey = crypto.getRandomValues(new Uint8Array(32));
  const wrapped = Crypto.wrapKey(recipient.publicKey, syncKey);
  assert.deepStrictEqual(Crypto.unwrapKey(recipient.privateKey, wrapped), syncKey);
  assert.strictEqual(Crypto.unwrapKey(stranger.privateKey, wrapped), undefined);
});

it("returns undefined, without throwing, for damaged input", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const aad = new Uint8Array();
  const sealed = Crypto.seal(key, new TextEncoder().encode("grant"), aad);
  const tampered = sealed.slice();
  tampered[tampered.length - 1]! ^= 1;
  for (const bad of [tampered, sealed.subarray(0, sealed.length - 1), sealed.subarray(0, 4)]) {
    assert.strictEqual(Crypto.open(key, bad, aad), undefined);
  }
  assert.strictEqual(Crypto.open(new Uint8Array(3), sealed, aad), undefined);

  const recipient = Crypto.generateWrapKeyPair();
  const wrapped = Crypto.wrapKey(recipient.publicKey, key);
  assert.strictEqual(Crypto.unwrapKey(recipient.privateKey, new Uint8Array(8)), undefined);
  assert.strictEqual(Crypto.unwrapKey(recipient.privateKey, wrapped.subarray(0, 50)), undefined);
  assert.strictEqual(Crypto.unwrapKey(new Uint8Array(8), wrapped), undefined);
});
