import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { makeCopilotAuth } from "./auth.ts";
import { COPILOT_TEST_LAYER, FakeCopilotRuntime } from "./fakeCopilotSdk.ts";
import { CopilotSdk, type CopilotSignInStep } from "./sdk.ts";

const DEVICE_CODE: CopilotSignInStep = {
  kind: "device-code",
  userCode: "ABCD-1234",
  verificationUri: "https://github.com/login/device",
  expiresIn: 900,
  interval: 5,
};
const COMPLETED: CopilotSignInStep = {
  kind: "completed",
  account: {
    accountId: "https://github.com:hubot",
    host: "https://github.com",
    login: "hubot",
    label: "hubot",
    kind: "gitHub",
    supportsInference: true,
    health: "available",
    statusMessage: "Available",
  },
};

const makeHarness = Effect.fn("CopilotAuth.test.makeHarness")(function* (
  steps: ReadonlyArray<CopilotSignInStep>,
  environment: NodeJS.ProcessEnv = {},
) {
  const runtime = new FakeCopilotRuntime();
  runtime.signInSteps = [...steps];
  let running = 0;
  let changed = 0;
  const controller = yield* makeCopilotAuth({
    instanceId: ProviderInstanceId.make("copilot-test"),
    usesOwnToken: false,
    binaryPath: "copilot",
    environment,
    cwd: "copilot-auth-test",
    onChanged: Effect.sync(() => {
      changed += 1;
    }),
  }).pipe(
    Effect.provideService(CopilotSdk, {
      open: () =>
        Effect.acquireRelease(
          Effect.sync(() => {
            running += 1;
            return runtime.client;
          }),
          () =>
            Effect.sync(() => {
              running -= 1;
            }),
        ),
    }),
  );
  const phase = (phase: ProviderAuthState["phase"]) =>
    controller.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === phase),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return { runtime, controller, phase, running: () => running, changed: () => changed };
});

const provide = Effect.provide(COPILOT_TEST_LAYER);

it.effect("switches Copilot to the account that signed in", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness([DEVICE_CODE, COMPLETED]);
    yield* h.controller.start("owner");
    yield* h.phase("succeeded");
    assert.deepEqual(h.runtime.accountCalls, [
      ["begin", { kind: "gitHub", method: "device-code" }],
      ["useAccount", "https://github.com:hubot"],
    ]);
    assert.strictEqual(h.changed(), 1);
    assert.strictEqual(h.running(), 0);
  }).pipe(Effect.scoped, provide),
);

it.effect.each([
  ["server", "web", "browser"],
  ["client", "device-code", "deviceCode"],
  // Mobile clients send no mode.
  [undefined, "device-code", "deviceCode"],
] as const)("signs in for a %s callback with %s, and cancel ends it", ([mode, method, type]) =>
  Effect.gen(function* () {
    const h = yield* makeHarness([
      method === "web"
        ? { kind: "open-url", url: "https://github.com/login/oauth/authorize?state=s" }
        : DEVICE_CODE,
    ]);
    const started = yield* h.controller.start("owner", undefined, undefined, undefined, mode);
    assert.strictEqual((yield* h.phase("waiting")).interaction?.type, type);
    yield* h.controller.cancel("owner", started.flowId!);
    assert.deepEqual(h.runtime.accountCalls, [
      ["begin", { kind: "gitHub", method }],
      ["cancel", "flow"],
    ]);
    assert.strictEqual(h.running(), 0);
    assert.strictEqual(h.changed(), 0);
  }).pipe(Effect.scoped, provide),
);

it.effect.each([true, false])(
  "saves the login in a plain file only when the user allows it (%s)",
  (allow) =>
    Effect.gen(function* () {
      const h = yield* makeHarness([
        { kind: "plaintext-consent-required" },
        allow ? COMPLETED : { kind: "failed", reason: "storage-declined", message: "declined" },
      ]);
      h.runtime.login = { isAuthenticated: false };
      const { flowId } = yield* h.controller.start("owner");
      const { interaction } = yield* h.phase("waiting");
      assert.strictEqual(interaction?.type, "plaintextStorage");
      yield* h.controller.respond!("owner", {
        instanceId: ProviderInstanceId.make("copilot-test"),
        flowId: flowId!,
        interactionId: interaction!.id,
        response: { type: "plaintextStorage", allow },
      });
      yield* h.phase(allow ? "succeeded" : "failed");
      assert.deepEqual(h.runtime.accountCalls.at(-1), ["allowPlaintext", allow]);
    }).pipe(Effect.scoped, provide),
);

it.effect("asks for a ghe.com address and rejects any other", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness([COMPLETED]);
    const { flowId } = yield* h.controller.start("owner", undefined, "enterprise");
    yield* h.phase("waiting");
    const respond = (host: string) =>
      h.controller.respond!("owner", {
        instanceId: ProviderInstanceId.make("copilot-test"),
        flowId: flowId!,
        interactionId: "enterpriseHost",
        response: { type: "credentials", values: { host } },
      });
    for (const host of ["github.example.com", "ghe.com.example.com", "a@evil.com/x.ghe.com"]) {
      assert.match((yield* Effect.flip(respond(host))).detail, /ends in \.ghe\.com/u);
    }
    yield* respond("https://Acme.ghe.com/");
    yield* h.phase("succeeded");
    assert.deepEqual(h.runtime.accountCalls[0], [
      "begin",
      { kind: "gitHubEnterpriseCloud", host: "acme.ghe.com", method: "device-code" },
    ]);
  }).pipe(Effect.scoped, provide),
);

it.effect("says why a login saved without a keychain stays", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness([]);
    h.runtime.signOutError = new Error("Failed to remove token: Keychain error: no backend");
    const error = yield* Effect.flip(h.controller.logout(Effect.void));
    assert.include(error.detail, "without a system keychain");
    assert.strictEqual(h.changed(), 0);
    h.runtime.signOutError = undefined;
    yield* h.controller.logout(Effect.void);
    assert.strictEqual(h.changed(), 1);
  }).pipe(Effect.scoped, provide),
);
