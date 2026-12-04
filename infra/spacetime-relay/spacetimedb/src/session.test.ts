import { describe, expect, it } from "vite-plus/test";

import { isAuthorizedParty, isCurrentSession } from "./session.ts";

const issuer = "https://clerk.example.test";
const now = 1_000n * 1_000_000n;
const session = { iss: issuer, sub: "user_1", sid: "sess_1", nbf: 990, iat: 1_000, exp: 1_060 };

describe("isCurrentSession", () => {
  it("takes a session token Clerk issued within the last two minutes", () => {
    expect(isCurrentSession(session, issuer, now)).toBe(true);
    expect(isCurrentSession({ ...session, nbf: 880 }, issuer, now)).toBe(true);
  });

  it("refuses an older session token, whatever its re-signed iat and exp say", () => {
    expect(isCurrentSession({ ...session, nbf: 879 }, issuer, now)).toBe(false);
    expect(isCurrentSession({ ...session, nbf: undefined }, issuer, now)).toBe(false);
  });

  it("refuses an expired session token, which a fixed server's copy still carries", () => {
    expect(isCurrentSession({ ...session, exp: 1_000 }, issuer, now)).toBe(true);
    expect(isCurrentSession({ ...session, exp: 999 }, issuer, now)).toBe(false);
    expect(isCurrentSession({ ...session, exp: undefined }, issuer, now)).toBe(false);
  });

  it("refuses anything but a session from the configured issuer", () => {
    expect(isCurrentSession({ ...session, iss: "https://other.test" }, issuer, now)).toBe(false);
    expect(isCurrentSession({ ...session, sid: undefined }, issuer, now)).toBe(false);
    expect(isCurrentSession({ ...session, client_id: "oauth_app" }, issuer, now)).toBe(false);
  });
});

describe("isAuthorizedParty", () => {
  const parties = "https://app.t3.codes, oauth_cli";

  it("takes any token when no parties are set", () => {
    expect(isAuthorizedParty({}, undefined)).toBe(true);
    expect(isAuthorizedParty({ azp: "https://elsewhere.test" }, " , ")).toBe(true);
  });

  it("takes a session token for a listed azp and an OAuth token for a listed client_id", () => {
    expect(isAuthorizedParty({ azp: "https://app.t3.codes" }, parties)).toBe(true);
    expect(isAuthorizedParty({ client_id: "oauth_cli" }, parties)).toBe(true);
  });

  it("takes a native app's session token, which has no azp", () => {
    expect(isAuthorizedParty({ sid: "sess_phone" }, parties)).toBe(true);
  });

  it("refuses an unlisted party, a partyless non-session token, and another OAuth app whatever its azp", () => {
    expect(isAuthorizedParty({ azp: "https://elsewhere.test", sid: "sess_web" }, parties)).toBe(
      false,
    );
    expect(isAuthorizedParty({}, parties)).toBe(false);
    expect(isAuthorizedParty({ sid: "sess_web", azp: null }, parties)).toBe(false);
    expect(
      isAuthorizedParty({ client_id: "oauth_other", azp: "https://app.t3.codes" }, parties),
    ).toBe(false);
  });
});
