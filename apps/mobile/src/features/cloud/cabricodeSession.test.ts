import { describe, expect, it } from "vite-plus/test";

import { parseInvitationId, readSession } from "./cabricodeSession";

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

it("reads the invitation ID from what was pasted", () => {
  expect(parseInvitationId(" inv_1 ")).toBe("inv_1");
  expect(parseInvitationId("https://cloud.example.com/invite/inv_1/")).toBe("inv_1");
  expect(parseInvitationId("https://cloud.example.com/join?invitationId=inv_1")).toBe("inv_1");
  expect(parseInvitationId("https://cloud.example.com/")).toBeNull();
  expect(parseInvitationId("../bootstrap")).toBeNull();
});
