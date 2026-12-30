import { assert, it } from "@effect/vitest";

import { isWrongMfaCode, makeCabriCodeAuth, SESSION_STORAGE_KEY } from "./cabricodeAuth.ts";

const user = { id: "user-1", email: "ada@example.com" };

function makeHarness() {
  const items = new Map<string, string>();
  const requests: Array<{ readonly path: string; readonly init: RequestInit }> = [];
  let answer: () => Response = () => Response.json(null);
  const auth = makeCabriCodeAuth({
    relayUrl: "https://cloud.example.com",
    storage: () => ({
      getSecureItem: (key) => items.get(key),
      setSecureItem: (key, value) => void items.set(key, value),
      removeSecureItem: (key) => void items.delete(key),
    }),
    fetch: async (url, init) => {
      requests.push({ path: new URL(String(url)).pathname, init: init ?? {} });
      return answer();
    },
  });
  return {
    auth,
    items,
    requests,
    answerWith: (next: () => Response) => {
      answer = next;
    },
    signIn: async () => {
      answer = () =>
        Response.json({ token: "raw", user }, { headers: { "set-auth-token": "signed" } });
      await auth.signIn({ email: user.email, password: "correct horse" });
    },
  };
}

const offline = () => {
  throw new TypeError("Network request failed");
};

it("signs in with the signed token and sends no cookies", async () => {
  const { auth, requests, answerWith, signIn } = makeHarness();
  await signIn();
  answerWith(() => Response.json({ token: "jwt" }));
  assert.strictEqual(await auth.port.getJwt(), "jwt");
  const { path, init } = requests.at(-1)!;
  assert.strictEqual(path, "/api/auth/token");
  assert.strictEqual(new Headers(init.headers).get("authorization"), "Bearer signed");
  assert.isTrue(requests.every((request) => request.init.credentials === "omit"));
});

it("stores nothing for a refused sign-in", async () => {
  const { auth, items, answerWith } = makeHarness();
  answerWith(() => Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 }));
  const error = await auth.signIn({ email: user.email, password: "wrong" }).catch((e) => e);
  assert.strictEqual(error.message, "That email and password do not match an account.");
  assert.strictEqual(items.size, 0);
});

it("joins with a new account, or the invited email's own, before anyone hears of the sign-in", async () => {
  const invitation = {
    id: "AbC123xyz",
    organizationName: "Analytical Engines",
    email: user.email,
    role: "member" as const,
    expiresAt: "2027-01-01T00:00:00.000Z",
  };
  const session = () => Response.json({ token: "signed", user });
  const taken = () =>
    Response.json({ code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" }, { status: 422 });
  for (const { answers, paths } of [
    { answers: [session, () => Response.json({})], paths: ["sign-up/email"] },
    {
      answers: [taken, session, () => Response.json({})],
      paths: ["sign-up/email", "sign-in/email"],
    },
  ]) {
    const { auth, requests, answerWith } = makeHarness();
    answerWith(() => Response.json(invitation));
    assert.deepStrictEqual(await auth.previewInvitation(invitation.id), invitation);

    const heardAfter: Array<number> = [];
    auth.port.subscribe(() => void heardAfter.push(requests.length));
    answerWith(() => answers.shift()!());
    await auth.joinOrganization({ invitation, name: "Ada", password: "correct horse" });

    const all = ["/v1/invitations/AbC123xyz/preview"].concat(
      [...paths, "organization/accept-invitation"].map((path) => `/api/auth/${path}`),
    );
    assert.deepStrictEqual(
      requests.map(({ path }) => path),
      all,
    );
    const header = (index: number, name: string) =>
      new Headers(requests.at(index)!.init.headers).get(name);
    assert.strictEqual(header(1, "x-cabricode-invitation-id"), invitation.id);
    assert.strictEqual(header(-1, "authorization"), "Bearer signed");
    assert.deepStrictEqual(heardAfter, [all.length]);
  }
});

it("asks for a code when the account wants one, and only then joins and signs in", async () => {
  const { auth, items, requests, answerWith } = makeHarness();
  let changes = 0;
  auth.port.subscribe(() => {
    changes += 1;
  });
  answerWith(() => Response.json({ mfaRequired: true, challengeToken: "challenge" }));
  assert.strictEqual(await auth.signIn({ email: user.email, password: "right" }), "challenge");
  assert.strictEqual(items.size + changes, 0);

  answerWith(() => Response.json({ code: "INVALID_MFA_CODE" }, { status: 401 }));
  const proof = { challengeToken: "challenge", code: "123456" };
  assert.isTrue(isWrongMfaCode(await auth.completeMfa(proof).catch((e) => e)));
  assert.strictEqual(items.size + changes, 0);

  answerWith(() => Response.json({ token: "raw", user }, { headers: { "set-auth-token": "s" } }));
  await auth.completeMfa({
    ...proof,
    invitation: {
      id: "AbC123xyz",
      organizationName: "Analytical Engines",
      email: user.email,
      role: "member",
      expiresAt: "2027-01-01T00:00:00.000Z",
    },
  });
  assert.deepStrictEqual(
    requests.slice(-2).map(({ path, init }) => [path, JSON.parse(String(init.body))]),
    [
      ["/v1/auth/mfa/complete", proof],
      ["/api/auth/organization/accept-invitation", { invitationId: "AbC123xyz" }],
    ],
  );
  assert.strictEqual(changes, 1);
  assert.isTrue(items.has(SESSION_STORAGE_KEY));
});

it("redeems a provider's one-time code, and stores nothing for a refused one", async () => {
  const code = { token: "one-time", state: "state", code_verifier: "verifier" };
  const { auth, items, requests, answerWith } = makeHarness();
  answerWith(() => Response.json({ message: "Invalid or expired token." }, { status: 404 }));
  assert.strictEqual(
    (await auth.signInWithCode(code).catch((e) => e)).message,
    "Invalid or expired token.",
  );
  assert.strictEqual(items.size, 0);

  answerWith(() => Response.json({ token: "raw", user }, { headers: { "set-auth-token": "s" } }));
  await auth.signInWithCode(code);
  const { path, init } = requests.at(-1)!;
  assert.strictEqual(path, "/api/auth/electron/token");
  assert.deepStrictEqual(JSON.parse(String(init.body)), code);
  assert.isTrue(items.has(SESSION_STORAGE_KEY));
});

it("invites with the account token and repeats the cloud's own refusal", async () => {
  const { auth, requests, answerWith, signIn } = makeHarness();
  await signIn();
  const answers = [
    () => Response.json({ token: "jwt" }),
    () => Response.json({ detail: "Already a member." }, { status: 409 }),
  ];
  answerWith(() => answers.shift()!());
  const error = await auth
    .inviteMember("org-1", { email: "grace@example.com", role: "member" })
    .catch((e) => e);
  assert.strictEqual(error.message, "Already a member.");
  const { path, init } = requests.at(-1)!;
  assert.strictEqual(path, "/v1/admin/orgs/org-1/invitations");
  assert.strictEqual(new Headers(init.headers).get("authorization"), "Bearer jwt");
});

it("keeps the account through an outage, and drops it once the server ends the session", async () => {
  const { auth, items, answerWith, signIn } = makeHarness();
  await signIn();
  let changes = 0;
  auth.port.subscribe(() => {
    changes += 1;
  });

  for (const outage of [offline, () => new Response("Bad gateway", { status: 502 })]) {
    answerWith(outage);
    assert.deepStrictEqual(await auth.port.getSession(), { user });
    assert.strictEqual((await auth.port.getJwt().catch((e) => e))._tag, "CloudAuthError");
  }
  assert.isTrue(items.has(SESSION_STORAGE_KEY));

  answerWith(() => Response.json({}, { status: 401 }));
  assert.isNull(await auth.port.getJwt());
  assert.strictEqual(changes, 1);
  assert.isNull(await auth.port.getSession());
});

it("signs this device out while the server is unreachable", async () => {
  const { auth, items, answerWith, signIn } = makeHarness();
  await signIn();
  answerWith(offline);
  await auth.signOut();
  assert.strictEqual(items.size, 0);
});
