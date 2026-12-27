import { asSuperadmin, fakeCloud, refusal } from "../testkit/admin";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const TOKEN = "GET /api/auth/token";
const ORGS = "GET /v1/admin/orgs";

describe("callAdmin", () => {
  // The token outlives a call on purpose, so each test loads its own copy.
  beforeEach(() => {
    vi.resetModules();
  });
  const listOrgs = async () => {
    const { callAdmin } = await import("./adminApi");
    return callAdmin((client) => client.organizations.list());
  };
  const numberedTokens = () => {
    let minted = 0;
    return () => Response.json({ token: `jwt-${++minted}` });
  };

  it("sends the session's JWT, and reuses it", async () => {
    const cloud = fakeCloud({ ...asSuperadmin, [TOKEN]: numberedTokens() });
    await Promise.all([listOrgs(), listOrgs()]);
    await listOrgs();
    expect(cloud.to(ORGS).map((call) => call.authorization)).toEqual(
      Array.from({ length: 3 }, () => "Bearer jwt-1"),
    );
  });

  it("asks once more with a new token when the server refuses the one it has", async () => {
    const cloud = fakeCloud({
      [TOKEN]: numberedTokens(),
      [ORGS]: ({ authorization }) =>
        authorization === "Bearer jwt-1"
          ? refusal("CabriCodeAuthError", 401, "Sign in to continue.")
          : Response.json({ orgs: [] }),
    });
    await expect(listOrgs()).resolves.toEqual({ orgs: [] });
    expect(cloud.to(ORGS)).toHaveLength(2);
  });

  it("gives up after one new token", async () => {
    const cloud = fakeCloud({
      [ORGS]: () => refusal("CabriCodeAuthError", 401, "Sign in to continue."),
    });
    await expect(listOrgs()).rejects.toThrow("Sign in to continue.");
    expect(cloud.to(ORGS)).toHaveLength(2);
  });

  it("never calls the API without a session", async () => {
    const cloud = fakeCloud({ [TOKEN]: () => Response.json({}, { status: 401 }) });
    await expect(listOrgs()).rejects.toThrow("Your session has ended.");
    expect(cloud.to(ORGS)).toHaveLength(0);
  });

  it.each([
    ["CabriCodeForbiddenError", 403, "Only a superadmin can do this."],
    ["CabriCodeNotFoundError", 404, "Organization not found."],
    ["CabriCodeConflictError", 409, "An organization needs an owner."],
  ])("tells the reader what a %s said", async (tag, status, detail) => {
    fakeCloud({ ["DELETE /v1/admin/orgs/org_1/members/m1"]: () => refusal(tag, status, detail) });
    const { callAdmin, errorMessage } = await import("./adminApi");
    const { CabriCodeOrgId } = await import("@t3tools/contracts/cabricodeCloud");
    const error = await callAdmin((client) =>
      client.organizations.removeMember({
        params: { orgId: CabriCodeOrgId.make("org_1"), memberId: "m1" },
      }),
    ).catch((cause: unknown) => cause);
    expect(errorMessage(error)).toBe(detail);
  });

  it("shows nothing of an answer the contract does not know", async () => {
    fakeCloud({ [ORGS]: () => new Response("<h1>Bad gateway</h1>", { status: 502 }) });
    const { errorMessage } = await import("./adminApi");
    const error = await listOrgs().catch((cause: unknown) => cause);
    expect(errorMessage(error)).toMatch(/did not answer/u);
  });
});
