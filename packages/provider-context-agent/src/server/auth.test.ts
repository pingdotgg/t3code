import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { CONTEXT_AGENT_AUTH_METHODS, makeContextAgentAuth } from "./auth.ts";

const instanceId = ProviderInstanceId.make("contextAgent");
const AUTHORIZATION_URL = "https://auth.openai.com/oauth/authorize?state=good";
const SECRET = "sk-never-in-state";

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

type Login =
  | { readonly _tag: "idle" | "completed" }
  | { readonly _tag: "pending"; readonly authorizationUrl: string }
  | { readonly _tag: "error"; readonly error: string };

/** The app's account and sign-in endpoints, with the add-account login the test moves along. */
const fakeApp = (input: { readonly current?: string } = {}) => {
  const sent: Array<Sent> = [];
  const profiles = [{ id: "first", provider: "openai", label: "ChatGPT 1", selected: true }];
  let login: Login = { _tag: "idle" };
  const view = () => ({ _tag: "subscription", profiles, login });
  const answer = (sent: Sent): { readonly status: number; readonly body: object } => {
    const intent = sent.body?.intent;
    if (sent.path.startsWith("/api/accounts?")) return { status: 200, body: view() };
    if (sent.path === "/api/auth" && sent.method === "GET")
      return { status: 200, body: { _tag: "signed-in", provider: input.current ?? "openai" } };
    if (sent.path === "/api/auth" && intent === "logout")
      return { status: 200, body: { _tag: "signed-out", provider: sent.body?.provider } };
    if (sent.body?.provider === "openai-compatible")
      return URL.canParse(String(sent.body.baseUrl))
        ? { status: 200, body: { _tag: "compatible-endpoint", accounts: [] } }
        : { status: 400, body: { error: "invalid_settings" } };
    switch (intent) {
      case "add":
        login = { _tag: "pending", authorizationUrl: AUTHORIZATION_URL };
        return { status: 200, body: view() };
      case "cancel":
        login = { _tag: "idle" };
        return { status: 200, body: view() };
      case "complete":
        if (!String(sent.body?.callbackUrl).includes("state=good"))
          return { status: 400, body: { error: "callback_state_mismatch" } };
        login = { _tag: "completed" };
        return { status: 200, body: view() };
      default:
        return { status: 404, body: { error: "not_found" } };
    }
  };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const text =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const entry: Sent = {
        method: request.method,
        path: `${url.pathname}${url.search}`,
        ...(text === "" ? {} : { body: JSON.parse(text) }),
      };
      sent.push(entry);
      const { status, body } = answer(entry);
      return HttpClientResponse.fromWeb(request, Response.json(body, { status }));
    }),
  );
  return {
    client,
    sent,
    /** The app's own callback listener received the provider's redirect, or the provider failed. */
    settle: (next: Login) => {
      login = next;
    },
  };
};

const harness = Effect.fnUntraced(function* (
  input: { readonly appUrl?: string; readonly current?: string } = {},
) {
  const app = fakeApp(input);
  const changed = yield* Ref.make(0);
  const controller = yield* makeContextAgentAuth({
    instanceId,
    appUrl: input.appUrl ?? "http://127.0.0.1:5173/",
    httpClient: app.client,
    onChanged: Ref.update(changed, (count) => count + 1),
    pollInterval: "5 millis",
  });
  const phase = (phase: ProviderAuthState["phase"]) =>
    controller.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === phase),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const stopped = yield* Ref.make(false);
  return {
    app,
    controller,
    phase,
    changes: Ref.get(changed),
    stopped: Ref.get(stopped),
    stopSessions: Ref.set(stopped, true),
  };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | SecureRandom.SecureRandom>) =>
  effect.pipe(Effect.scoped, Effect.provide(SecureRandom.layerWebCrypto));

describe("context-agent sign-in", () => {
  it.live("adds a subscription account through the app's login without stopping threads", () =>
    run(
      Effect.gen(function* () {
        const { app, controller, phase, changes, stopped, stopSessions } = yield* harness();
        const ready = yield* controller.subscribe("owner").pipe(
          Stream.filter((state) => state.methods !== undefined),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.deepEqual(ready.methods, CONTEXT_AGENT_AUTH_METHODS);
        yield* controller.start("owner", stopSessions, "openai");
        const waiting = yield* phase("waiting");
        assert.deepEqual(waiting.interaction, {
          type: "browser",
          id: waiting.flowId!,
          url: AUTHORIZATION_URL,
          requiresConsent: false,
          acceptsCallback: true,
        });
        // The app names the account after the ones it already has.
        assert.deepInclude(app.sent, {
          method: "POST",
          path: "/api/accounts",
          body: { provider: "openai", intent: "add", label: "ChatGPT 2" },
        });
        app.settle({ _tag: "completed" });
        assert.strictEqual((yield* phase("succeeded")).message, "Sign-in complete.");
        assert.strictEqual(yield* changes, 1);
        assert.isFalse(yield* stopped);
        assert.isFalse(app.sent.some((sent) => sent.body?.intent === "cancel"));
      }),
    ),
  );

  it.live("a pasted address finishes the login, and a wrong one leaves it waiting", () =>
    run(
      Effect.gen(function* () {
        const { app, controller, phase } = yield* harness();
        yield* controller.start("owner", Effect.void, "anthropic");
        const waiting = yield* phase("waiting");
        const flowId = waiting.flowId!;
        const wrong = yield* controller
          .complete("owner", { flowId, callbackUrl: "http://localhost:1455/cb?state=bad" })
          .pipe(Effect.flip);
        assert.strictEqual(
          wrong.detail,
          "This address belongs to another sign-in. Copy the address of the latest one.",
        );
        assert.strictEqual((yield* phase("waiting")).flowId, flowId);
        const callbackUrl = "http://localhost:1455/cb?code=c&state=good";
        yield* controller.complete("owner", { flowId, callbackUrl });
        assert.deepInclude(app.sent, {
          method: "POST",
          path: "/api/accounts",
          body: { provider: "anthropic", intent: "complete", callbackUrl },
        });
        yield* phase("succeeded");
      }),
    ),
  );

  it.live("cancelling the sign-in tells the app to stop waiting for it", () =>
    run(
      Effect.gen(function* () {
        const { app, controller, phase } = yield* harness();
        yield* controller.start("owner", Effect.void, "openai");
        const waiting = yield* phase("waiting");
        yield* controller.cancel("owner", waiting.flowId!);
        assert.deepInclude(app.sent, {
          method: "POST",
          path: "/api/accounts",
          body: { provider: "openai", intent: "cancel" },
        });
      }),
    ),
  );

  it.live("a login the app ended with an error fails with what to do next", () =>
    run(
      Effect.gen(function* () {
        const { app, controller, phase, changes } = yield* harness();
        yield* controller.start("owner", Effect.void, "openai");
        yield* phase("waiting");
        app.settle({ _tag: "error", error: "login_failed" });
        assert.strictEqual(
          (yield* phase("failed")).message,
          "The ChatGPT sign-in failed. Start again.",
        );
        assert.strictEqual(yield* changes, 0);
        assert.isFalse(app.sent.some((sent) => sent.body?.intent === "cancel"));
      }),
    ),
  );

  it.live("an endpoint's key goes only to the app and never into the sign-in state", () =>
    run(
      Effect.gen(function* () {
        const { app, controller, phase, changes } = yield* harness();
        const seen: Array<ProviderAuthState> = [];
        yield* controller.subscribe("owner").pipe(
          Stream.runForEach((state) => Effect.sync(() => seen.push(state))),
          Effect.forkScoped,
        );
        yield* controller.start("owner", Effect.void, "openai-compatible");
        const waiting = yield* phase("waiting");
        assert.strictEqual(waiting.interaction?.type, "credentials");
        const respond = (values: Record<string, string>) =>
          controller.respond!("owner", {
            instanceId,
            flowId: waiting.flowId!,
            interactionId: waiting.interaction!.id,
            response: { type: "credentials", values },
          });
        const missing = yield* respond({ label: "Local", baseUrl: " ", apiKey: SECRET }).pipe(
          Effect.flip,
        );
        assert.strictEqual(missing.detail, "Enter the endpoint's base URL.");
        // The app's refusal goes back to the form, which stays open to correct.
        const refused = yield* respond({
          label: "Local",
          baseUrl: "localhost",
          apiKey: SECRET,
        }).pipe(Effect.flip);
        assert.strictEqual(refused.detail, "Check the endpoint's base URL.");
        assert.strictEqual((yield* phase("waiting")).interaction?.type, "credentials");
        yield* respond({ label: "Local", baseUrl: "http://localhost:8080/v1", apiKey: SECRET });
        yield* phase("succeeded");
        const created = app.sent.filter((sent) => sent.body?.intent === "create");
        assert.lengthOf(created, 2);
        assert.deepEqual(created.at(-1), {
          method: "POST",
          path: "/api/accounts",
          body: {
            provider: "openai-compatible",
            intent: "create",
            label: "Local",
            baseUrl: "http://localhost:8080/v1",
            apiKey: SECRET,
          },
        });
        assert.strictEqual(yield* changes, 1);
        assert.isFalse(seen.some((state) => JSON.stringify(state).includes(SECRET)));
      }),
    ),
  );

  it.live("a key is never sent to an app on another machine", () =>
    run(
      Effect.gen(function* () {
        const { app, controller, phase } = yield* harness({ appUrl: "http://192.168.0.5:5173" });
        yield* controller.start("owner", Effect.void, "openai-compatible");
        assert.strictEqual(
          (yield* phase("failed")).message,
          "A key is passed only to a context-agent app on this machine. Register the endpoint where the app runs.",
        );
        assert.isFalse(app.sent.some((sent) => sent.method === "POST"));
      }),
    ),
  );

  it.live("signing out ends the subscription account the app runs on", () =>
    run(
      Effect.gen(function* () {
        const { app, controller, changes, stopped, stopSessions } = yield* harness({
          current: "anthropic",
        });
        const state = yield* controller.logout(stopSessions);
        assert.strictEqual(state.message, "Signed out of Claude in the context-agent app.");
        assert.deepInclude(app.sent, {
          method: "POST",
          path: "/api/auth",
          body: { intent: "logout", provider: "anthropic" },
        });
        assert.isTrue(yield* stopped);
        assert.strictEqual(yield* changes, 1);
      }),
    ),
  );

  it.live("an app running on an endpoint has no sign-in to end", () =>
    run(
      Effect.gen(function* () {
        const { app, controller } = yield* harness({ current: "openai-compatible" });
        const refused = yield* controller.logout(Effect.void).pipe(Effect.flip);
        assert.include(refused.detail, "which has no sign-in to end");
        assert.isFalse(app.sent.some((sent) => sent.method === "POST"));
      }),
    ),
  );
});
