import { parseInvitationId } from "@t3tools/client-runtime/relay";
import { stripSecureCookiePrefix } from "better-auth/cookies";
import { describe, expect, it } from "vite-plus/test";

import { readSession, sessionCookiePrefixes } from "./cabricodeSession";

const session = { user: { id: "user-1", name: "Ada", email: "ada@example.com" } };

describe("readSession", () => {
  it("keeps the stored account while the server is unreachable", () => {
    const unanswered = { error: { status: 0 }, isPending: false };
    expect(readSession({ ...unanswered, data: session })).toEqual(session);
    expect(() => readSession({ ...unanswered, data: null })).toThrow();
  });

  it("is signed out only once the server says so", () => {
    expect(() => readSession({ data: null, error: null, isPending: true })).toThrow();
    expect(readSession({ data: null, error: null, isPending: false })).toBeNull();
    expect(readSession({ data: null, error: { status: 401 }, isPending: false })).toBeNull();
    expect(() => readSession({ data: {}, error: null, isPending: false })).toThrow();
  });
});

it.each([
  ["https://cloud.example.com", "__Host-cabricode.session_token"],
  ["http://localhost:8787", "cabricode.session_token"],
])("recognizes the session cookie %s sets", (relayUrl, cookie) => {
  // How `expoClient` compares them.
  const name = stripSecureCookiePrefix(cookie);
  expect(sessionCookiePrefixes(relayUrl).some((prefix) => name.startsWith(prefix))).toBe(true);
});

it("reads the invitation ID from what was pasted", () => {
  expect(parseInvitationId("https://cloud.example.com/accept-invitation?id=AbC123xyz")).toBe(
    "AbC123xyz",
  );
  expect(parseInvitationId(" inv_1 ")).toBe("inv_1");
  expect(parseInvitationId("https://cloud.example.com/invite/inv_1/")).toBe("inv_1");
  expect(parseInvitationId("https://cloud.example.com/join?invitationId=inv_1")).toBe("inv_1");
  expect(parseInvitationId("https://cloud.example.com/")).toBeNull();
  expect(parseInvitationId("../bootstrap")).toBeNull();
});
