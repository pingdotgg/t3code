// oxlint-disable effecttsgo/node-builtin-import -- Checks the PKCE challenge the way the cloud does.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopCabriCodeAuth from "./DesktopCabriCodeAuth.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const user = { id: "user-1", name: "Ada", email: "ada@example.com" };
const mainWindow = { id: 1 };

const memoryKeychain = (value?: string, failure?: Error) => {
  const store = { value };
  const run = async <A>(use: () => A) => {
    if (failure) throw failure;
    return use();
  };
  return {
    store,
    open: async () => ({
      getPassword: () => run(() => store.value),
      setPassword: (next: string) => run(() => void (store.value = next)),
      deleteCredential: () =>
        run(() => {
          store.value = undefined;
          return true;
        }),
    }),
  };
};

const setup = (
  respond: (request: HttpClientRequest.HttpClientRequest) => Response,
  keychain = memoryKeychain(),
  platform: NodeJS.Platform = "darwin",
) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const opened: URL[] = [];
  const dialogs: string[] = [];
  const sent: string[] = [];
  const auth = DesktopCabriCodeAuth.make(
    { relayUrl: "https://cloud.example.com", appUrl: "https://app.example.com" },
    keychain.open,
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          isDevelopment: false,
          platform,
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(ElectronApp.ElectronApp, {
          whenReady: Effect.void,
        } as unknown as ElectronApp.ElectronApp["Service"]),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          showErrorBox: (title: string) => Effect.sync(() => void dialogs.push(title)),
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
        Layer.succeed(ElectronShell.ElectronShell, {
          openExternal: (url: unknown) =>
            Effect.sync(() => {
              opened.push(new URL(String(url)));
              return true;
            }),
        } as ElectronShell.ElectronShell["Service"]),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          currentMainOrFirst: Effect.succeedSome(mainWindow),
          reveal: () => Effect.sync(() => void sent.push("reveal")),
          sendAll: (channel: string) => Effect.sync(() => void sent.push(channel)),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requests.push(request);
            return Effect.succeed(HttpClientResponse.fromWeb(request, respond(request)));
          }),
        ),
      ),
    ),
  );
  return { auth, requests, opened, dialogs, sent, stored: keychain.store };
};

const callbackToken = (state: string) =>
  Buffer.from(JSON.stringify({ identifier: "one-time-code", state })).toString("base64url");

const jsonBody = (request: HttpClientRequest.HttpClientRequest): Record<string, string> =>
  request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {};

describe("DesktopCabriCodeAuth", () => {
  it.effect("signs in through the browser and keeps the session token in the keychain", () => {
    const { auth, requests, opened, sent, stored } = setup((request) =>
      request.url.endsWith("/electron/token")
        ? Response.json({ token: "session-token", user })
        : request.url.endsWith("/token")
          ? Response.json({ token: "short-lived-jwt" })
          : Response.json({ session: { token: "session-token" }, user }),
    );
    return Effect.gen(function* () {
      const cloudAuth = yield* auth;
      yield* cloudAuth.signIn;
      const page = opened[0]!;
      assert.strictEqual(page.origin + page.pathname, "https://app.example.com/sign-in");
      assert.strictEqual(page.searchParams.get("scheme"), "cabricode");

      yield* cloudAuth.receiveCallback({ token: callbackToken(page.searchParams.get("state")!) });
      const exchange = jsonBody(requests[0]!);
      assert.strictEqual(exchange.token, "one-time-code");
      assert.strictEqual(
        NodeCrypto.createHash("sha256").update(exchange.code_verifier!).digest("base64url"),
        page.searchParams.get("code_challenge"),
      );
      assert.strictEqual(stored.value, "session-token");
      assert.deepStrictEqual(sent, ["desktop:cloud-auth-session-changed", "reveal"]);

      // The renderer gets the profile and a JWT, never the session token.
      assert.deepStrictEqual(yield* cloudAuth.getSession, { user: { ...user, image: null } });
      assert.strictEqual(requests[1]!.headers.authorization, "Bearer session-token");
      assert.strictEqual(yield* cloudAuth.getJwt, "short-lived-jwt");

      yield* cloudAuth.signOut;
      assert.isUndefined(stored.value);
      assert.isNull(yield* cloudAuth.getSession);
    });
  });

  it.effect("rejects a callback this app did not start", () => {
    const { auth, requests, dialogs, stored } = setup(() => Response.json({ token: "attacker" }));
    return Effect.gen(function* () {
      const cloudAuth = yield* auth;
      yield* cloudAuth.receiveCallback({ token: callbackToken("unknown") });
      yield* cloudAuth.signIn;
      yield* cloudAuth.receiveCallback({ token: callbackToken("unknown") });
      yield* cloudAuth.receiveCallback({ token: "not a token" });
      assert.strictEqual(dialogs.length, 3);
      assert.strictEqual(requests.length, 0);
      assert.isUndefined(stored.value);
    });
  });

  it.effect("tells an unanswered read apart from a signed-out one", () => {
    let response = () => new Response(null, { status: 503 });
    const { auth } = setup(() => response(), memoryKeychain("session-token"));
    return Effect.gen(function* () {
      const cloudAuth = yield* auth;
      assert.strictEqual((yield* Effect.flip(cloudAuth.getSession)).operation, "get-session");
      assert.strictEqual((yield* Effect.flip(cloudAuth.getJwt)).operation, "get-jwt");
      response = () => new Response(null, { status: 401 });
      assert.isNull(yield* cloudAuth.getJwt);
      response = () => Response.json(null);
      assert.isNull(yield* cloudAuth.getSession);
    });
  });

  it.effect("signs in without a Linux keychain, but reports a keychain macOS cannot read", () => {
    const unavailable = memoryKeychain(undefined, new Error("No Secret Service provider found"));
    const respond = () => Response.json({ token: "session-token", session: {}, user });
    const linux = setup(respond, unavailable, "linux");
    const mac = setup(respond, unavailable, "darwin");
    return Effect.gen(function* () {
      const cloudAuth = yield* linux.auth;
      assert.isNull(yield* cloudAuth.getSession);
      yield* cloudAuth.signIn;
      yield* cloudAuth.receiveCallback({
        token: callbackToken(linux.opened[0]!.searchParams.get("state")!),
      });
      assert.strictEqual((yield* cloudAuth.getSession)?.user.id, "user-1");

      assert.strictEqual(
        (yield* Effect.flip((yield* mac.auth).getSession)).operation,
        "read-keychain",
      );
    });
  });
});
