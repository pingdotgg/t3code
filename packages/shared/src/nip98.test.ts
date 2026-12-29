import { schnorr } from "@noble/curves/secp256k1";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- hashes synchronously, independent of the code under test
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import { nostrAuthorizationHeader, nostrPublicKey } from "./nip98.ts";

describe("nostrAuthorizationHeader", () => {
  it("signs the exact request with the key it names", () => {
    const secretKey = new Uint8Array(32).fill(7);
    const body = new TextEncoder().encode('{"a":1}');
    const header = nostrAuthorizationHeader({
      secretKey,
      url: "https://relay.example.test/x",
      method: "POST",
      body,
      createdAt: 1_798_000_000,
      random: new Uint8Array(48).fill(9),
    });
    const event = JSON.parse(Buffer.from(header.slice("Nostr ".length), "base64").toString());
    const id = NodeCrypto.createHash("sha256")
      .update(JSON.stringify([0, event.pubkey, event.created_at, 27235, event.tags, ""]))
      .digest("hex");
    expect(event).toMatchObject({ id, kind: 27235, pubkey: nostrPublicKey(secretKey) });
    expect(schnorr.verify(event.sig, id, event.pubkey)).toBe(true);
    expect(event.tags.slice(0, 3)).toEqual([
      ["u", "https://relay.example.test/x"],
      ["method", "POST"],
      ["payload", NodeCrypto.createHash("sha256").update(body).digest("hex")],
    ]);
  });
});
