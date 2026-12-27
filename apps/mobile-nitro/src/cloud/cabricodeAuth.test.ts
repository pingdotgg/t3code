import { assert, it } from "@effect/vitest";

import { makeCabriCodeAuth, SESSION_STORAGE_KEY } from "./cabricodeAuth.ts";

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
