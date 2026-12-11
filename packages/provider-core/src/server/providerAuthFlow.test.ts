import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderSetupError,
  type ProviderAuthInteraction,
  type ProviderAuthResponse,
  type ProviderAuthState,
} from "@t3tools/contracts";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderAuthFlow from "./providerAuthFlow.ts";

const instanceId = ProviderInstanceId.make("auth-flow-test");
const method = { id: "browser", name: "Browser", description: null, type: "agent" as const };

const makeHarness = Effect.gen(function* () {
  const approved = yield* Deferred.make<void>();
  const verified = yield* Deferred.make<void>();
  const started = yield* Deferred.make<void>();
  let attempts = 0;
  const controller = yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "provider", key: "shared-agent" },
    methods: Effect.succeed([method]),
    authenticate: (_, context) =>
      Effect.gen(function* () {
        attempts++;
        yield* context.setInteraction(
          {
            type: "browser",
            id: "consent",
            url: "https://example.com/login",
            requiresConsent: true,
          },
          (response) =>
            response.type === "browser" && response.action === "accept"
              ? Deferred.succeed(approved, undefined).pipe(Effect.asVoid)
              : Effect.void,
        );
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(approved);
        yield* context.verifying;
        yield* Deferred.await(verified);
      }),
    logout: Effect.void,
  });
  const phase = (phase: ProviderAuthState["phase"], owner = "owner") =>
    controller.subscribe(owner).pipe(
      Stream.filter((state) => state.phase === phase),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return { controller, phase, started, verified, attempts: () => attempts };
});

it.effect("requires owner consent and provider verification before success", () =>
  Effect.gen(function* () {
    const { controller, phase, started, verified, attempts } = yield* makeHarness;
    const state = yield* controller.start("owner");
    yield* Deferred.await(started);
    const response = {
      instanceId,
      flowId: state.flowId!,
      interactionId: "consent",
      response: { type: "browser" as const, action: "accept" as const },
    };
    const other = yield* phase("waiting", "other");
    assert.isNull(other.interaction);
    assert.isNull(other.flowId);
    assert.isTrue(
      (yield* controller.respond!("other", response).pipe(Effect.result))._tag === "Failure",
    );
    assert.isTrue(
      (yield* controller.respond!("owner", { ...response, interactionId: "stale" }).pipe(
        Effect.result,
      ))._tag === "Failure",
    );
    yield* controller.start("owner");
    assert.strictEqual(attempts(), 1);
    yield* controller.respond!("owner", response);
    yield* phase("verifying");
    yield* Deferred.succeed(verified, undefined);
    assert.strictEqual((yield* phase("succeeded")).phase, "succeeded");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("cancellation rejects late consent and permits another login", () =>
  Effect.gen(function* () {
    const { controller, started, phase } = yield* makeHarness;
    const state = yield* controller.start("owner");
    yield* Deferred.await(started);
    yield* controller.cancel("owner", state.flowId!);
    assert.strictEqual((yield* phase("cancelled")).phase, "cancelled");
    assert.isTrue(
      (yield* controller.respond!("owner", {
        instanceId,
        flowId: state.flowId!,
        interactionId: "consent",
        response: { type: "browser", action: "accept" },
      }).pipe(Effect.result))._tag === "Failure",
    );
    const next = yield* controller.start("other");
    assert.notStrictEqual(next.flowId, state.flowId);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "keeps admitted provider processes alive through sign-in and hands them to stopSessions after success",
  () =>
    Effect.gen(function* () {
      const { controller, phase, started, verified } = yield* makeHarness;
      let closed = false;
      let stopped = false;
      yield* controller.withAccess!(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
          }),
        ),
      );
      const state = yield* controller.start(
        "owner",
        Effect.sync(() => {
          stopped = true;
        }),
      );
      yield* Deferred.await(started);
      assert.isFalse(closed);
      assert.isTrue(
        (yield* controller.withAccess!(Effect.void).pipe(Effect.result))._tag === "Failure",
      );
      yield* controller.respond!("owner", {
        instanceId,
        flowId: state.flowId!,
        interactionId: "consent",
        response: { type: "browser", action: "accept" },
      });
      yield* phase("verifying");
      assert.isFalse(stopped);
      yield* Deferred.succeed(verified, undefined);
      yield* phase("succeeded");
      assert.isTrue(stopped);
      assert.isFalse(closed);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("shared credential invalidation closes admitted processes before permitting reuse", () =>
  Effect.gen(function* () {
    const { controller } = yield* makeHarness;
    let closed = false;
    yield* controller.withAccess!(
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;
        }),
      ),
    );
    yield* controller.invalidate!;
    assert.isTrue(closed);
    assert.strictEqual(yield* controller.withAccess!(Effect.succeed("new process")), "new process");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  {
    interaction: {
      type: "credentials",
      id: "credentials",
      fields: [{ name: "token", label: "Token", secret: true }],
    },
    response: { type: "credentials", values: { token: "private-token" } },
  },
] satisfies ReadonlyArray<{
  interaction: ProviderAuthInteraction;
  response: ProviderAuthResponse;
}>)(
  "keeps $interaction.type responses private and waits for adapter verification",
  ({ interaction, response }) =>
    Effect.gen(function* () {
      const received = yield* Deferred.make<ProviderAuthResponse>();
      const controller = yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "t3", key: "binding" },
        methods: Effect.succeed([method]),
        authenticate: (_, context) =>
          Effect.gen(function* () {
            yield* context.setInteraction(interaction, (response) =>
              Deferred.succeed(received, response).pipe(Effect.asVoid),
            );
            yield* Deferred.await(received);
            yield* context.verifying;
            return yield* Effect.never;
          }),
        logout: Effect.void,
      });
      const state = yield* controller.start("owner");
      const pending = yield* controller.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "waiting"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.deepStrictEqual(pending.interaction, interaction);
      const hidden = yield* controller
        .subscribe("other")
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      assert.isNull(hidden.interaction);
      yield* controller.respond!("owner", {
        instanceId,
        flowId: state.flowId!,
        interactionId: interaction.id,
        response,
      });
      assert.deepStrictEqual(yield* Deferred.await(received), response);
      const verifying = yield* controller.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "verifying"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.isNull(verifying.interaction);
      assert.notInclude(verifying.message ?? "", "private-token");
      yield* controller.cancel("owner", state.flowId!);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("shows a device code only to its owner without treating it as authenticated", () =>
  Effect.gen(function* () {
    const controller = yield* ProviderAuthFlow.make({
      instanceId,
      credentialBinding: { owner: "provider", key: "device" },
      methods: Effect.succeed([method]),
      authenticate: (_, context) =>
        context
          .setInteraction({
            type: "deviceCode",
            id: "code",
            url: "https://example.com/device",
            userCode: "ABCD-EFGH",
          })
          .pipe(Effect.andThen(Effect.never)),
      logout: Effect.void,
    });
    const start = yield* controller.start("owner");
    const waiting = yield* controller.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === "waiting"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    assert.strictEqual(waiting.interaction?.type, "deviceCode");
    assert.strictEqual(waiting.authorizationUrl, "https://example.com/device");
    const other = yield* controller
      .subscribe("other")
      .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
    assert.isNull(other.interaction);
    assert.isNull(other.authorizationUrl);
    yield* controller.cancel("owner", start.flowId!);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  {
    failure: Effect.fail(
      new ProviderSetupError({
        instanceId,
        operation: "authenticate",
        detail: "This account cannot sign in. Choose another account.",
      }),
    ),
    message: "This account cannot sign in. Choose another account.",
  },
  {
    failure: Effect.die(new Error("private-token in native diagnostics")),
    message: "Sign-in failed. Start again.",
  },
])("publishes only safe authentication failure text %#", ({ failure, message }) =>
  Effect.gen(function* () {
    const controller = yield* ProviderAuthFlow.make({
      instanceId,
      credentialBinding: { owner: "t3", key: "failure" },
      methods: Effect.succeed([method]),
      authenticate: () => failure,
      logout: Effect.void,
    });
    yield* controller.start("owner");
    const failed = yield* controller.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === "failed"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    assert.strictEqual(failed.message, message);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const makeBlockingResponseHarness = Effect.gen(function* () {
  const entered = yield* Deferred.make<void>();
  const cleanupStarted = yield* Deferred.make<void>();
  const cleanupReleased = yield* Deferred.make<void>();
  const cleanupFinished = yield* Deferred.make<void>();
  const authenticationFinished = yield* Deferred.make<void>();
  let responses = 0;
  const controller = yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "t3", key: "blocked-response" },
    methods: Effect.succeed([method]),
    authenticate: (_, context) =>
      Effect.gen(function* () {
        yield* context.setInteraction(
          {
            type: "browser",
            id: "blocked",
            url: "https://example.com/login",
            requiresConsent: true,
          },
          () =>
            Effect.gen(function* () {
              responses++;
              yield* Deferred.succeed(entered, undefined);
              return yield* Effect.never;
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  yield* Deferred.succeed(cleanupStarted, undefined);
                  yield* Deferred.await(cleanupReleased);
                  yield* Deferred.succeed(cleanupFinished, undefined);
                }),
              ),
            ),
        );
        yield* Deferred.await(authenticationFinished);
      }),
    logout: Effect.void,
  });
  const start = yield* controller.start("owner");
  yield* controller.subscribe("owner").pipe(
    Stream.filter((state) => state.phase === "waiting"),
    Stream.runHead,
  );
  const input = {
    instanceId,
    flowId: start.flowId!,
    interactionId: "blocked",
    response: { type: "browser" as const, action: "accept" as const },
  };
  const response = yield* controller.respond!("owner", input).pipe(Effect.exit, Effect.forkChild);
  yield* Deferred.await(entered);
  return {
    controller,
    input,
    response,
    cleanupStarted,
    cleanupReleased,
    cleanupFinished,
    authenticationFinished,
    responses: () => responses,
  };
});

it.effect.each(["cancel", "logout"] as const)(
  "%s interrupts and awaits a blocked adapter response before admitting another sign-in",
  (action) =>
    Effect.gen(function* () {
      const harness = yield* makeBlockingResponseHarness;
      const duplicate = yield* Effect.flip(harness.controller.respond!("owner", harness.input));
      assert.include(duplicate.detail, "already in progress");
      assert.equal(harness.responses(), 1);
      const stopping = yield* (
        action === "cancel"
          ? harness.controller.cancel("owner", harness.input.flowId)
          : harness.controller.logout(Effect.void)
      ).pipe(Effect.forkChild);
      yield* Deferred.await(harness.cleanupStarted);
      assert.isTrue(yield* harness.controller.isChangingCredentials!);
      assert.isUndefined(stopping.pollUnsafe());
      const premature = yield* Effect.flip(harness.controller.start("other"));
      assert.include(premature.detail, "in progress");
      yield* Deferred.succeed(harness.cleanupReleased, undefined);
      yield* Fiber.join(stopping);
      assert.isTrue(yield* Deferred.isDone(harness.cleanupFinished));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(harness.response)));
      assert.isFalse(yield* harness.controller.isChangingCredentials!);
      assert.notEqual((yield* harness.controller.start("other")).flowId, harness.input.flowId);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("rebuilding a controller leaves sessions it admitted to their owners", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { controller } = yield* makeHarness.pipe(Effect.provideService(Scope.Scope, scope));
    let closed = false;
    yield* controller.withAccess!(
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;
        }),
      ),
    );
    yield* Scope.close(scope, Exit.void);
    assert.isFalse(closed);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "profile import hands sessions to stopSessions, stops ones still starting, and gates access until credentials are saved",
  () =>
    Effect.gen(function* () {
      const controller = yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "t3", key: "handoff-binding" },
        methods: Effect.succeed([method]),
        authenticate: () => Effect.void,
        logout: Effect.void,
      });
      let closed = false;
      yield* controller.withAccess!(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
          }),
        ),
      );
      // A session still starting may read the old credentials, and stopSessions cannot see it.
      const opening = yield* Deferred.make<void>();
      const starting = yield* controller.withAccess!(
        Deferred.succeed(opening, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(opening);
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const imported = yield* controller.adoptCredentials!(
        Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(release))),
        Effect.sync(() => {
          assert.isFalse(closed);
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(writing);
      const denied = yield* controller.withAccess!(Effect.succeed("old credential process")).pipe(
        Effect.result,
      );
      assert.strictEqual(denied._tag, "Failure");
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* Fiber.join(imported)).phase, "succeeded");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(starting)));
      assert.isFalse(closed);
      assert.strictEqual(
        yield* controller.withAccess!(Effect.succeed("new credential process")),
        "new credential process",
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "an outside account change while idle stops sessions still starting and moves the credential generation",
  () =>
    Effect.gen(function* () {
      const controller = yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "t3", key: "external-idle" },
        methods: Effect.succeed([method]),
        authenticate: () => Effect.void,
        logout: Effect.void,
      });
      let closed = false;
      yield* controller.withAccess!(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
          }),
        ),
      );
      const opening = yield* Deferred.make<void>();
      const starting = yield* controller.withAccess!(
        Deferred.succeed(opening, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(opening);
      const before = yield* controller.credentialGeneration!;
      const external = yield* controller.externalChanges!.pipe(
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* controller.reportExternalChange!;
      assert.isTrue(Exit.isFailure(yield* Fiber.join(starting)));
      assert.isTrue(Option.isSome(yield* Fiber.join(external)));
      // A started session is the caller's to release after its turn.
      assert.isFalse(closed);
      assert.notStrictEqual(yield* controller.credentialGeneration!, before);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("cancel interrupts a blocked complete callback without holding the flow lock", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const controller = yield* ProviderAuthFlow.make({
      instanceId,
      credentialBinding: { owner: "provider", key: "blocked-complete" },
      methods: Effect.succeed([method]),
      authenticate: (_, context) =>
        context
          .setInteraction(
            {
              type: "browser",
              id: "browser",
              url: "https://example.com/login",
              requiresConsent: false,
              acceptsCallback: true,
            },
            undefined,
            () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
                ),
              ),
          )
          .pipe(Effect.andThen(Effect.never)),
      logout: Effect.void,
    });
    const start = yield* controller.start("owner");
    yield* controller.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === "waiting"),
      Stream.runHead,
    );
    const completing = yield* controller
      .complete("owner", {
        flowId: start.flowId!,
        callbackUrl: "http://127.0.0.1:4444/callback?state=s&code=c",
      })
      .pipe(Effect.exit, Effect.forkChild);
    yield* Deferred.await(entered);
    const duplicate = yield* Effect.flip(
      controller.complete("owner", {
        flowId: start.flowId!,
        callbackUrl: "http://127.0.0.1:4444/callback?state=s&code=c",
      }),
    );
    assert.include(duplicate.detail, "already in progress");
    yield* controller.cancel("owner", start.flowId!);
    yield* Deferred.await(interrupted);
    assert.isTrue(Exit.isFailure(yield* Fiber.join(completing)));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "stops sessions on failure only after credentials may have changed, and keeps succeeded phase if stopSessions fails after auth succeeds",
  () =>
    Effect.gen(function* () {
      let stoppedOnPureVerifyFailure = false;
      let closedOnPureVerifyFailure = false;
      const failAfterVerifyOnly = yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "provider", key: "verify-only-fail" },
        methods: Effect.succeed([method]),
        authenticate: (_, context) =>
          Effect.gen(function* () {
            yield* context.verifying;
            return yield* new ProviderSetupError({
              instanceId,
              operation: "verify",
              detail: "Verification failed before writing.",
            });
          }),
        logout: Effect.void,
      });
      yield* failAfterVerifyOnly.withAccess!(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            closedOnPureVerifyFailure = true;
          }),
        ),
      );
      yield* failAfterVerifyOnly.start(
        "owner",
        Effect.sync(() => {
          stoppedOnPureVerifyFailure = true;
        }),
      );
      const failedVerifyOnly = yield* failAfterVerifyOnly.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(failedVerifyOnly.message, "Verification failed before writing.");
      assert.isFalse(stoppedOnPureVerifyFailure);
      assert.isFalse(closedOnPureVerifyFailure);

      let stoppedOnMutatedFailure = false;
      let closedOnMutatedFailure = false;
      const failAfterMutation = yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "provider", key: "mutated-fail" },
        methods: Effect.succeed([method]),
        authenticate: (_, context) =>
          Effect.gen(function* () {
            yield* context.markCredentialsChanged;
            yield* context.verifying;
            return yield* new ProviderSetupError({
              instanceId,
              operation: "verify",
              detail: "Verification failed.",
            });
          }),
        logout: Effect.void,
      });
      yield* failAfterMutation.withAccess!(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            closedOnMutatedFailure = true;
          }),
        ),
      );
      yield* failAfterMutation.start(
        "owner",
        Effect.sync(() => {
          stoppedOnMutatedFailure = true;
        }),
      );
      const failed = yield* failAfterMutation.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(failed.message, "Verification failed.");
      assert.isTrue(stoppedOnMutatedFailure);
      assert.isFalse(closedOnMutatedFailure);

      let closedOnStopFailure = false;
      const succeedWithStopFailure = yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "provider", key: "stop-fail" },
        methods: Effect.succeed([method]),
        authenticate: (_, context) => context.verifying,
        logout: Effect.void,
      });
      yield* succeedWithStopFailure.withAccess!(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            closedOnStopFailure = true;
          }),
        ),
      );
      yield* succeedWithStopFailure.start(
        "owner",
        Effect.fail(
          new ProviderSetupError({
            instanceId,
            operation: "start",
            detail: "Could not stop all sessions.",
          }),
        ),
      );
      const succeeded = yield* succeedWithStopFailure.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "succeeded"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.include(succeeded.message ?? "", "Sign-in complete.");
      assert.isFalse(closedOnStopFailure);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("stops sessions on cancel only when credentials may have changed", () =>
  Effect.gen(function* () {
    const mutated = yield* Deferred.make<void>();
    let stoppedAfterMutation = false;
    let closedAfterMutation = false;
    const cancelAfterMutation = yield* ProviderAuthFlow.make({
      instanceId,
      credentialBinding: { owner: "provider", key: "cancel-mutated" },
      methods: Effect.succeed([method]),
      authenticate: (_, context) =>
        Effect.gen(function* () {
          yield* context.markCredentialsChanged;
          yield* Deferred.succeed(mutated, undefined);
          return yield* Effect.never;
        }),
      logout: Effect.void,
    });
    yield* cancelAfterMutation.withAccess!(
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          closedAfterMutation = true;
        }),
      ),
    );
    const mutatedFlow = yield* cancelAfterMutation.start(
      "owner",
      Effect.sync(() => {
        stoppedAfterMutation = true;
      }),
    );
    yield* Deferred.await(mutated);
    const cancelledMutated = yield* cancelAfterMutation.cancel("owner", mutatedFlow.flowId!);
    assert.strictEqual(cancelledMutated.phase, "cancelled");
    assert.isTrue(stoppedAfterMutation);
    assert.isFalse(closedAfterMutation);

    const waiting = yield* Deferred.make<void>();
    let stoppedBeforeMutation = false;
    let closedBeforeMutation = false;
    const cancelBeforeMutation = yield* ProviderAuthFlow.make({
      instanceId,
      credentialBinding: { owner: "provider", key: "cancel-clean" },
      methods: Effect.succeed([method]),
      authenticate: (_, context) =>
        Effect.gen(function* () {
          yield* context.verifying;
          yield* Deferred.succeed(waiting, undefined);
          return yield* Effect.never;
        }),
      logout: Effect.void,
    });
    yield* cancelBeforeMutation.withAccess!(
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          closedBeforeMutation = true;
        }),
      ),
    );
    const cleanFlow = yield* cancelBeforeMutation.start(
      "owner",
      Effect.sync(() => {
        stoppedBeforeMutation = true;
      }),
    );
    yield* Deferred.await(waiting);
    // `codex login` in a terminal meanwhile: the cancelled sign-in stops nothing, so the change
    // is reported once it settles.
    const external = yield* cancelBeforeMutation.externalChanges!.pipe(
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* cancelBeforeMutation.reportExternalChange!;
    const cancelledClean = yield* cancelBeforeMutation.cancel("owner", cleanFlow.flowId!);
    assert.strictEqual(cancelledClean.phase, "cancelled");
    assert.isFalse(stoppedBeforeMutation);
    assert.isFalse(closedBeforeMutation);
    assert.isTrue(Option.isSome(yield* Fiber.join(external)));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "lets respond finish cleanly when authenticate fails immediately after receiving input",
  () =>
    Effect.gen(function* () {
      const submitted = yield* Deferred.make<string>();
      const controller = yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "provider", key: "fast-fail" },
        methods: Effect.succeed([method]),
        authenticate: (_, context) =>
          Effect.gen(function* () {
            yield* context.setInteraction(
              {
                type: "credentials",
                id: "creds",
                fields: [{ name: "key", label: "Key", secret: true }],
              },
              (response) =>
                response.type === "credentials"
                  ? Deferred.succeed(submitted, response.values.key ?? "").pipe(Effect.asVoid)
                  : Effect.void,
            );
            yield* Deferred.await(submitted);
            return yield* new ProviderSetupError({
              instanceId,
              operation: "verify",
              detail: "Rejected immediately.",
            });
          }),
        logout: Effect.void,
      });
      const start = yield* controller.start("owner");
      yield* controller.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "waiting"),
        Stream.runHead,
      );
      const respondResult = yield* controller.respond!("owner", {
        instanceId,
        flowId: start.flowId!,
        interactionId: "creds",
        response: { type: "credentials", values: { key: "abc" } },
      }).pipe(Effect.exit);
      assert.isTrue(Exit.isSuccess(respondResult));
      const failed = yield* controller.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(failed.message, "Rejected immediately.");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "reports whether setInteraction published and bounds awaiting a hung response callback",
  () =>
    Effect.gen(function* () {
      const results: boolean[] = [];
      const entered = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const releaseAuth = yield* Deferred.make<void>();
      const authEnded = yield* Deferred.make<void>();
      const controller = yield* ProviderAuthFlow.make({
        instanceId,
        credentialBinding: { owner: "provider", key: "bounded-response" },
        methods: Effect.succeed([method]),
        authenticate: (_, context) =>
          Effect.gen(function* () {
            results.push(
              yield* context.setInteraction(
                {
                  type: "browser",
                  id: "consent",
                  url: "https://example.com/login",
                  requiresConsent: true,
                },
                () =>
                  Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() =>
                      Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
                    ),
                  ),
              ),
            );
            yield* Deferred.await(releaseAuth);
            yield* context.verifying;
            results.push(
              yield* context.setInteraction({
                type: "browser",
                id: "late-consent",
                url: "https://example.com/late",
                requiresConsent: true,
              }),
            );
            yield* Deferred.succeed(authEnded, undefined);
          }),
        logout: Effect.void,
      });
      const start = yield* controller.start("owner");
      yield* controller.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "waiting"),
        Stream.runHead,
      );
      const responding = yield* controller.respond!("owner", {
        instanceId,
        flowId: start.flowId!,
        interactionId: "consent",
        response: { type: "browser", action: "accept" },
      }).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Deferred.succeed(releaseAuth, undefined);
      yield* Deferred.await(authEnded);
      yield* TestClock.adjust(0);
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(interrupted);
      const succeeded = yield* controller.subscribe("owner").pipe(
        Stream.filter((state) => state.phase === "succeeded"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(succeeded.phase, "succeeded");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(responding)));
      assert.isFalse(yield* controller.isChangingCredentials!);
      assert.deepEqual(results, [true, false]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
