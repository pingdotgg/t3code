import { T3CHAT_PLAN_TUNNEL_LIMITS, tunnelCapFromRefusal } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";

import {
  clerkPrimaryEmail,
  getLink,
  linkUrl,
  PLAN_TUNNEL_LIMITS,
  tunnelCap,
  tunnelCapRefusal,
  unlink,
} from "./t3chat.ts";
import { jsonReply, recordingHttp } from "./testKit.ts";

const SECRET = "shared-link-secret";
const config = { base_url: "https://chat.example.test", link_secret: SECRET };

const fakeHttp = (status: number, body: unknown) => recordingHttp(() => jsonReply(status, body));

describe("tunnelCap", () => {
  it("raises the default for a paid plan, and an override replaces both", () => {
    expect(tunnelCap(3, undefined, undefined)).toBe(3);
    expect(tunnelCap(3, undefined, "free")).toBe(3);
    expect(tunnelCap(3, undefined, "pro")).toBe(10);
    expect(tunnelCap(3, undefined, "premier")).toBe(100);
    expect(tunnelCap(20, undefined, "pro")).toBe(20);
    expect(tunnelCap(3, 1, "premier")).toBe(1);
  });

  it("matches the caps clients show", () => {
    expect(PLAN_TUNNEL_LIMITS.pro).toBe(T3CHAT_PLAN_TUNNEL_LIMITS.pro);
    expect(PLAN_TUNNEL_LIMITS.premier).toBe(T3CHAT_PLAN_TUNNEL_LIMITS.premier);
  });

  it("refuses in words clients read the cap back from", () => {
    expect(tunnelCapFromRefusal(tunnelCapRefusal(10))).toBe(10);
    expect(tunnelCapFromRefusal("Remote access needs a linked T3 Connect account.")).toBeNull();
  });
});

describe("linkUrl", () => {
  it("signs link tokens in the format T3 Chat verifies", async () => {
    const url = new URL(linkUrl(config, "user_1", "a@b.co", 1_000));
    expect(`${url.origin}${url.pathname}`).toBe("https://chat.example.test/link/t3code");
    const [payload = "", signature = ""] = (url.searchParams.get("token") ?? "").split(".");
    // Verified with Web Crypto, as T3 Chat does, rather than the signing library.
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      "HMAC",
      key,
      Buffer.from(signature, "base64url"),
      encoder.encode(payload),
    );
    expect(verified).toBe(true);
    expect(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))).toEqual({
      v: 1,
      sub: "user_1",
      email: "a@b.co",
      exp: 1_600,
    });
  });
});

describe("getLink", () => {
  it("asks T3 Chat for the link with the shared secret", () => {
    const t3Chat = fakeHttp(200, { link: { email: "theo@t3.chat", plan: "premier", linkedAt: 1 } });
    expect(getLink(t3Chat.http, config, "user_1")).toEqual({
      email: "theo@t3.chat",
      plan: "premier",
    });
    expect(t3Chat.requests).toEqual([
      {
        url: "https://chat.example.test/api/t3code/link",
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
        body: JSON.stringify({ clerkUserId: "user_1" }),
      },
    ]);
  });

  it("returns null for no link and throws for a failure or an unknown plan", () => {
    expect(getLink(fakeHttp(200, { link: null }).http, config, "user_1")).toBeNull();
    expect(() => getLink(fakeHttp(500, {}).http, config, "user_1")).toThrow("500");
    expect(() =>
      getLink(fakeHttp(200, { link: { email: "a@b.co", plan: "ultra" } }).http, config, "user_1"),
    ).toThrow("unexpected");
  });

  it("unlinks through T3 Chat", () => {
    const t3Chat = fakeHttp(200, { ok: true });
    unlink(t3Chat.http, config, "user_1");
    expect(t3Chat.requests.map((request) => request.url)).toEqual([
      "https://chat.example.test/api/t3code/unlink",
    ]);
  });
});

describe("clerkPrimaryEmail", () => {
  it("reads the primary address, not the first one", () => {
    const clerk = fakeHttp(200, {
      primary_email_address_id: "idn_2",
      email_addresses: [
        { id: "idn_1", email_address: "old@b.co" },
        { id: "idn_2", email_address: "a@b.co" },
      ],
    });
    expect(clerkPrimaryEmail(clerk.http, "https://api.clerk.test", "sk_test", "user_1")).toBe(
      "a@b.co",
    );
    expect(clerk.requests[0]).toMatchObject({
      url: "https://api.clerk.test/v1/users/user_1",
      method: "GET",
      headers: { authorization: "Bearer sk_test" },
    });
  });

  it("throws without a primary address", () => {
    const clerk = fakeHttp(200, { primary_email_address_id: null, email_addresses: [] });
    expect(() => clerkPrimaryEmail(clerk.http, "https://api.clerk.test", "sk", "user_1")).toThrow(
      "no primary email",
    );
  });
});
