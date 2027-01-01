import { describe, expect, it } from "@effect/vitest";
import {
  type CabriCodeAccountProviderCredential,
  CabriCodeOrgId,
} from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Redacted from "effect/Redacted";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import {
  buildNativeSignInCallbackUrl,
  buildNativeSignInUrl,
  changePassword,
  createAccountAtoms,
  createNativeSignIn,
  fetchSsoProviders,
  leaveOrg,
  newProviderCredentialDraft,
  parseNativeSignInCallbackUrl,
  PROVIDER_CREDENTIAL_KINDS,
  providerCredentialName,
  readMfaChallenge,
  readProviderCredentialDraft,
  replacedProviderCredential,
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
      return HttpClientResponse.fromWeb(
        request,
        status === 204 ? new Response(null, { status }) : Response.json(answer, { status }),
      );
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
        signIn: Effect.succeedNone,
      });
      expect(yield* read).toMatchObject({ activeOrganizationId: null });

      yield* setActiveOrg.run(registry, orgId);
      expect(yield* read).toMatchObject({ activeOrganizationId: orgId });
    }),
  );
});

describe("two-factor authentication", () => {
  it("tells a challenge from a session", () => {
    expect(readMfaChallenge({ mfaRequired: true, challengeToken: "once" })).toBe("once");
    for (const answer of [null, { token: "signed", user: {} }, { mfaRequired: true }]) {
      expect(readMfaChallenge(answer)).toBeNull();
    }
  });

  it.effect("reads the status again once it is on", () =>
    Effect.gen(function* () {
      let enabled = false;
      const { client, requests } = fakeCloud({
        "GET /v1/account/mfa": () => [
          200,
          { enabled, verifiedAt: null, remainingBackupCodes: enabled ? 10 : 0, requiredByOrgs: [] },
        ],
        "POST /v1/account/mfa/verify": () => {
          enabled = true;
          return [200, { backupCodes: ["ABCD-EFGH"] }];
        },
      });
      const { mfaStatusAtom, verifyMfa } = createAccountAtoms(
        Atom.runtime(Layer.succeed(HttpClient.HttpClient, client)),
        { label: "test", relayUrl: () => relayUrl },
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.set(managedRelaySessionAtom, {
        accountId: "user-1",
        readClerkToken: () => Effect.succeed("jwt-1"),
        signIn: Effect.succeedNone,
      });
      registry.mount(mfaStatusAtom);
      const read = AtomRegistry.getResult(registry, mfaStatusAtom, { suspendOnWaiting: true });
      expect(yield* read).toMatchObject({ enabled: false });
      yield* verifyMfa.run(registry, "123 456");
      expect(requests.at(-1)?.body ?? requests.at(-2)?.body).toEqual({ code: "123 456" });
      expect(yield* read).toMatchObject({ enabled: true, remainingBackupCodes: 10 });
    }),
  );
});

describe("provider credentials", () => {
  const saved: CabriCodeAccountProviderCredential = {
    id: "cred-1",
    provider: "anthropic",
    label: "Work",
    envVarName: "ANTHROPIC_API_KEY",
    secretHint: "…abcd",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  };

  it("fills the form in from the provider", () => {
    const drafts = PROVIDER_CREDENTIAL_KINDS.map((kind) => newProviderCredentialDraft(kind, []));
    expect(drafts.map(({ label, envVarName }) => [label, envVarName])).toEqual([
      ["Anthropic", "ANTHROPIC_API_KEY"],
      ["OpenAI", "OPENAI_API_KEY"],
      ["Google Gemini", "GEMINI_API_KEY"],
      ["OpenRouter", "OPENROUTER_API_KEY"],
      ["", ""],
    ]);
    expect(newProviderCredentialDraft("anthropic", [saved]).label).toBe("Work");
    expect(providerCredentialName("custom", mSource)).toBe("Custom");
  });

  it("says which saved key a draft replaces, as the cloud will match it", () => {
    expect(replacedProviderCredential([saved], { envVarName: " anthropic_api_key " })).toBe(saved);
    expect(replacedProviderCredential([saved], { envVarName: "OPENAI_API_KEY" })).toBeUndefined();
  });

  it("tidies the names, never the secret, and refuses what the cloud would", () => {
    const draft = {
      provider: "custom",
      label: " Mistral ",
      envVarName: " mistral_api_key ",
      secret: " key ",
    } as const;
    const input = readProviderCredentialDraft(draft, mSource);
    expect(input).toMatchObject({ label: "Mistral", envVarName: "MISTRAL_API_KEY" });
    expect(Redacted.value(input.secret)).toBe(" key ");
    for (const [wrong, problem] of [
      [{ label: " " }, /label/],
      [{ label: "a".repeat(81) }, /label/],
      [{ envVarName: "1KEY" }, /environment variable/],
      [{ envVarName: "MY-KEY" }, /environment variable/],
      [{ secret: "  " }, /key/],
      [{ secret: "k".repeat(4_097) }, /key/],
    ] as const) {
      expect(() => readProviderCredentialDraft({ ...draft, ...wrong }, mSource)).toThrow(problem);
    }
  });

  it("refuses reserved variables and keys of several lines, as the cloud does", () => {
    const draft = { provider: "custom", label: "Mistral", envVarName: "KEY", secret: "k" } as const;
    for (const envVarName of [
      "PATH",
      "BASH_FUNC_X",
      "LD_PRELOAD",
      "DOCKER_HOST",
      "NODE_OPTIONS",
      "PYTHONPATH",
      "PERL5LIB",
      "RUBYOPT",
      "JAVA_TOOL_OPTIONS",
      "GIT_SSH_COMMAND",
      "GIT_CONFIG_COUNT",
      "CABRICODE_SANDBOX_ID",
      "BETTER_AUTH_SECRET",
      " path ",
    ]) {
      expect(() => readProviderCredentialDraft({ ...draft, envVarName }, mSource)).toThrow(
        /reserved/,
      );
    }
    // Refused for how it starts, before the reserved names are looked at.
    expect(() =>
      readProviderCredentialDraft({ ...draft, envVarName: "_JAVA_OPTIONS" }, mSource),
    ).toThrow(/starts with a letter/);
    for (const envVarName of ["GITHUB_TOKEN", "NODE_AUTH_TOKEN", "PATH_KEY", "MY_PATH"]) {
      expect(readProviderCredentialDraft({ ...draft, envVarName }, mSource)).toMatchObject({
        envVarName,
      });
    }
    for (const secret of ["a\nb", "a\rb", "a\r\nb", "key\n", "a\0b"]) {
      expect(() => readProviderCredentialDraft({ ...draft, secret }, mSource)).toThrow(
        /single line/,
      );
    }
  });

  it.effect("are read again once one was saved or deleted", () =>
    Effect.gen(function* () {
      let credentials: ReadonlyArray<CabriCodeAccountProviderCredential> = [];
      const { client, requests } = fakeCloud({
        "GET /v1/account/provider-credentials": () => [200, { credentials }],
        "PUT /v1/account/provider-credentials": () => {
          credentials = [saved];
          return [200, saved];
        },
        "DELETE /v1/account/provider-credentials/cred-1": () => {
          credentials = [];
          return [204, null];
        },
      });
      const atoms = createAccountAtoms(Atom.runtime(Layer.succeed(HttpClient.HttpClient, client)), {
        label: "test",
        relayUrl: () => relayUrl,
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.set(managedRelaySessionAtom, {
        accountId: "user-1",
        readClerkToken: () => Effect.succeed("jwt-1"),
        signIn: Effect.succeedNone,
      });
      registry.mount(atoms.providerCredentialsAtom);
      const read = AtomRegistry.getResult(registry, atoms.providerCredentialsAtom, {
        suspendOnWaiting: true,
      });
      expect(yield* read).toEqual([]);

      const draft = { ...newProviderCredentialDraft("anthropic", []), secret: "sk-ant-abcd" };
      yield* atoms.saveProviderCredential.run(
        registry,
        readProviderCredentialDraft(draft, mSource),
      );
      expect(yield* read).toEqual([saved]);
      expect(requests.find(({ route }) => route.startsWith("PUT"))).toMatchObject({
        authorization: "Bearer jwt-1",
        body: draft,
      });

      yield* atoms.deleteProviderCredential.run(registry, saved.id);
      expect(yield* read).toEqual([]);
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
