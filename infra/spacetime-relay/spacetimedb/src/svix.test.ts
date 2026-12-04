import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { verifySvix } from "./svix.ts";

const key = NodeCrypto.randomBytes(24);
const secret = `whsec_${key.toString("base64")}`;
const body = JSON.stringify({ type: "session.revoked", data: { id: "sess_1" } });
const now = 1_800_000_000;
const sign = (id: string, timestamp: number, payload: string) =>
  NodeCrypto.createHmac("sha256", key).update(`${id}.${timestamp}.${payload}`).digest("base64");
const headers = (signature: string, timestamp = now) => ({
  id: "msg_1",
  timestamp: String(timestamp),
  signature,
});

describe("verifySvix", () => {
  it("takes a delivery signed with the secret, among other signatures", () => {
    expect(verifySvix(secret, headers(`v1,${sign("msg_1", now, body)}`), body, now)).toBe(true);
    expect(
      verifySvix(secret, headers(`v1,bogus v1,${sign("msg_1", now, body)}`), body, now + 60),
    ).toBe(true);
  });

  it("refuses a changed body, another id, a stale delivery, or another version", () => {
    const signature = `v1,${sign("msg_1", now, body)}`;
    expect(verifySvix(secret, headers(signature), `${body} `, now)).toBe(false);
    expect(verifySvix(secret, { ...headers(signature), id: "msg_2" }, body, now)).toBe(false);
    expect(verifySvix(secret, headers(signature), body, now + 301)).toBe(false);
    expect(verifySvix(secret, headers(`v2,${sign("msg_1", now, body)}`), body, now)).toBe(false);
    expect(verifySvix(secret, headers(""), body, now)).toBe(false);
  });
});
