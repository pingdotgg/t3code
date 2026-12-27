import { describe, expect, it } from "@effect/vitest";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import {
  buildNativeSignInCallbackUrl,
  buildNativeSignInUrl,
  changePassword,
  createAccountAtoms,
  createNativeSignIn,
  fetchSsoProviders,
  leaveOrg,
  parseNativeSignInCallbackUrl,
  revokeAccountSession,
} from "./cabricodeAccount.ts";

const relayUrl = "https://cloud.example.com";
const target = { relayUrl, sessionJwt: "jwt-1" };
const orgId = CabriCodeOrgId.make("org-1");

/** A cloud that answers from `answers`, by `METHOD /path`, and remembers what it was asked. */
const fakeCloud = (answers: Record<string, () => readonly [number, unknown]>) => {
  const requests: Array<{ route: string; authorization: string | undefined; body: unknown }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const route = `${request.method} ${new URL(request.url).pathname}`;
      const body = request.body._tag === "Uint8Array" ? request.body.body : null;
      requests.push({
        route,
        authorization: request.headers.authorization,
        body: body && JSON.parse(new TextDecoder().decode(body)),
      });
      const [status, answer] = answers[route]!();
      return HttpClientResponse.fromWeb(request, Response.json(answer, { status }));
    }),
  );
  return { requests, client };
};

describe("account requests", () => {
  it.effect("are signed as the person, except the one the sign-in page makes", () => {
    const { requests, client } = fakeCloud({
      "POST /v1/account/password": () => [200, { ok: true, revokedSessions: 2, revokedApiKeys: 1 }],
      "POST /v1/orgs/org-1/leave": () => [
        409,
        { _tag: "CabriCodeConflictError", detail: "The last owner cannot leave." },
      ],
      "DELETE /v1/account/sessions/s-1": () => [200, { revoked: true }],
      "GET /v1/auth/sso-providers": () => [
        200,
        { providers: [{ providerId: "acme", displayName: "Acme", kind: "oidc" }] },
      ],
    });
    return Effect.gen(function* () {
      // Spaces are part of a password.
      const input = { currentPassword: "old", newPassword: " new secret " };
      expect(yield* changePassword(target, input)).toMatchObject({ revokedSessions: 2 });
      expect(yield* Effect.flip(leaveOrg(target, orgId))).toMatchObject({
        _tag: "CabriCodeConflictError",
        detail: "The last owner cannot leave.",
      });
      yield* revokeAccountSession(target, "s-1");
      expect(yield* fetchSsoProviders(relayUrl)).toEqual([
        { providerId: "acme", displayName: "Acme", kind: "oidc" },
      ]);
      expect(requests.map(({ authorization }) => authorization)).toEqual([
        "Bearer jwt-1",
        "Bearer jwt-1",
        "Bearer jwt-1",
        undefined,
      ]);
      expect(requests[0]?.body).toEqual(input);
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  });

  it.effect("never send a password over plain HTTP", () => {
    const { requests, client } = fakeCloud({});
    return Effect.gen(function* () {
      yield* Effect.flip(
        changePassword(
          { ...target, relayUrl: "http://cloud.example.com" },
          { currentPassword: "old", newPassword: "new secret" },
        ),
      );
      expect(requests).toEqual([]);
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  });
});

describe("createAccountAtoms", () => {
  it.effect("reads the active organization again once it changed", () =>
    Effect.gen(function* () {
      let active: string | null = null;
      const { client } = fakeCloud({
        "GET /v1/account/active-org": () => [
          200,
          { activeOrganizationId: active, organizations: [] },
        ],
        "PUT /v1/account/active-org": () => {
          active = orgId;
          return [200, { activeOrganizationId: active }];
        },
      });
      const { activeOrgAtom, setActiveOrg } = createAccountAtoms(
        Atom.runtime(Layer.succeed(HttpClient.HttpClient, client)),
        { label: "test", relayUrl: () => relayUrl },
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const read = AtomRegistry.getResult(registry, activeOrgAtom, { suspendOnWaiting: true });

      registry.mount(activeOrgAtom);
      expect(yield* Effect.flip(read)).toMatchObject({ _tag: "CabriCodeAuthError" });

      registry.set(managedRelaySessionAtom, {
        accountId: "user-1",
        readClerkToken: () => Effect.succeed("jwt-1"),
      });
      expect(yield* read).toMatchObject({ activeOrganizationId: null });

      yield* setActiveOrg.run(registry, orgId);
      expect(yield* read).toMatchObject({ activeOrganizationId: orgId });
    }),
  );
});

describe("signing in through the system browser", () => {
  it("derives the challenge as RFC 7636 does", () => {
    // Appendix B.
    const bytes = Uint8Array.from([
      116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77,
      105, 214, 191, 240, 91, 88, 5, 88, 83, 132, 141, 121,
    ]);
    expect(createNativeSignIn((length) => bytes.slice(0, length))).toMatchObject({
      codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    });
  });

  it("opens the sign-in page with the challenge and never the verifier", () => {
    const signIn = createNativeSignIn((length) => new Uint8Array(length).fill(7));
    const url = new URL(
      buildNativeSignInUrl({
        appUrl: "https://app.example.com",
        scheme: "cabricode",
        signIn,
        providerId: "acme",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://app.example.com/sign-in");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "electron",
      scheme: "cabricode",
      state: signIn.state,
      code_challenge: signIn.codeChallenge,
      code_challenge_method: "S256",
      provider: "acme",
    });
    expect(url.href).not.toContain(signIn.codeVerifier);
  });

  it("takes a code only from the callback of its own sign-in", () => {
    const expected = { scheme: "cabricode", state: "state-1" };
    const callback = buildNativeSignInCallbackUrl({ ...expected, code: "code-1" });
    // What the web app and Better Auth's desktop client encode.
    expect(callback).toBe(
      `cabricode://auth/callback#token=${btoa('{"identifier":"code-1","state":"state-1"}').replace(/=+$/, "")}`,
    );
    expect(parseNativeSignInCallbackUrl(callback, expected)).toBe("code-1");
    for (const [value, other] of [
      [callback, { ...expected, state: "state-2" }],
      [callback, { ...expected, scheme: "cabricode-dev" }],
      [callback.replace("auth/callback", "auth/other"), expected],
      ["cabricode://auth/callback#token=%%%", expected],
      ["cabricode://auth/callback#token=", expected],
    ] as const) {
      expect(parseNativeSignInCallbackUrl(value, other), value).toBeNull();
    }
  });
});
