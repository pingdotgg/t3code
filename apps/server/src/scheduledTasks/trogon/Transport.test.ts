import { assert, it } from "@effect/vitest";
import { AckPolicy } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";

import * as SecretResolverTestkit from "../../secrets/SecretResolver.testkit.ts";
import {
  acceptsConsumer,
  connectionOptions,
  handleDelivery,
  readConfig,
  readStatusConfiguration,
  UNREADABLE_CREDENTIALS,
  type Delivery,
} from "./Transport.ts";

const config = { owner: "west" };

function fixture() {
  const outcome: Array<string> = [];
  const message = {
    subject: "t3code.due.v1.service.west.task1",
    headers: headers(),
    ack: () => outcome.push("ack"),
    nak: (ms?: number) => outcome.push(`nak:${ms}`),
    term: () => outcome.push("term"),
    working: () => outcome.push("working"),
  };
  message.headers.set("Trogon-Schedule-Id", "a".repeat(32));
  message.headers.set("Trogon-Schedule-Occurrence-Sequence", "18446744073709551615");
  message.headers.set("Trogon-Schedule-Occurrence-At", "2026-12-15T03:00:00Z");
  return { message, outcome };
}

it.effect("requires an explicit owner token when opting in to Trogon", () =>
  Effect.gen(function* () {
    const configured = (env: Record<string, string>) =>
      readConfig.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));
    assert.isUndefined(yield* configured({}));
    for (const owner of [config.owner, `~${"a".repeat(43)}`]) {
      assert.deepEqual(
        yield* configured({ T3CODE_TASK_CLOCK: "trogon", T3CODE_TROGON_OWNER: owner }),
        { owner },
      );
    }
    yield* configured({ T3CODE_TASK_CLOCK: "trogon", T3CODE_TROGON_OWNER: "west.*" }).pipe(
      Effect.flip,
    );
  }),
);

const local = { T3CODE_TROGON_NATS_URL: "nats://127.0.0.1:4222" };
const remote = { T3CODE_TROGON_NATS_URL: "nats://broker.example.org:4222" };
const credentials = {
  T3CODE_TROGON_NATS_CREDS_PROVIDER: "work",
  T3CODE_TROGON_NATS_CREDS_REF: "op://vault/scheduler/credentials",
};

const layerSecrets = SecretResolverTestkit.layerTest((references) =>
  references.map(({ provider, reference }) =>
    provider === credentials.T3CODE_TROGON_NATS_CREDS_PROVIDER &&
    reference === credentials.T3CODE_TROGON_NATS_CREDS_REF
      ? "fixture"
      : undefined,
  ),
);

const optionsFor = (env: Record<string, string>) =>
  connectionOptions.pipe(
    Effect.provide(
      Layer.merge(ConfigProvider.layer(ConfigProvider.fromEnv({ env })), layerSecrets),
    ),
  );

const statusConfigurationFor = (env: Record<string, string>) =>
  readStatusConfiguration.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

it.effect("asks the secret provider again after an unreadable credential", () =>
  Effect.gen(function* () {
    const invalidated: Array<unknown> = [];
    const unreadable = Layer.succeed(
      SecretResolver,
      SecretResolver.of({
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: (references) => Effect.sync(() => invalidated.push(references)),
        label: (provider) => Effect.succeed(provider),
      }),
    );
    const failure = yield* connectionOptions.pipe(
      Effect.provide(
        Layer.merge(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...remote, ...credentials } })),
          unreadable,
        ),
      ),
      Effect.flip,
    );
    assert.strictEqual(failure.message, UNREADABLE_CREDENTIALS);
    assert.deepEqual(invalidated, [
      [
        {
          provider: credentials.T3CODE_TROGON_NATS_CREDS_PROVIDER,
          reference: credentials.T3CODE_TROGON_NATS_CREDS_REF,
        },
      ],
    ]);
  }),
);

it.effect("requires a named credential and TLS outside loopback", () =>
  Effect.gen(function* () {
    const options = yield* optionsFor({ ...remote, ...credentials });
    assert.equal(options.servers, "broker.example.org:4222");
    assert.deepEqual(options.tls, {});
    assert.isFunction(options.authenticator);
    yield* optionsFor(remote).pipe(Effect.flip);

    const secureSocket = { T3CODE_TROGON_NATS_URL: "wss://broker.example.org:8443" };
    yield* optionsFor(secureSocket).pipe(Effect.flip);
    const socket = yield* optionsFor({ ...secureSocket, ...credentials });
    assert.equal(socket.servers, "wss://broker.example.org:8443/");
    assert.isTrue("wssOnly" in socket && socket.wssOnly);
    assert.isTrue(socket.ignoreClusterUpdates);
    assert.isUndefined(socket.tls);
    assert.isFunction(socket.authenticator);

    const loopback = yield* optionsFor(local);
    assert.isTrue(loopback.ignoreClusterUpdates);
    assert.isUndefined(loopback.authenticator);
    assert.deepEqual(yield* statusConfigurationFor({ ...remote, ...credentials }), {
      endpoint: "nats://broker.example.org:4222",
      authentication: "secret-provider",
      credentialProvider: SecretProviderId.make("work"),
    });
    assert.deepEqual(yield* statusConfigurationFor(local), {
      endpoint: "nats://127.0.0.1:4222",
      authentication: "none",
    });
  }),
);

it.effect("rejects unsafe endpoints and never drops a configured credential on loopback", () =>
  Effect.gen(function* () {
    for (const env of [
      {},
      { T3CODE_TROGON_NATS_URL: "https://localhost:4222" },
      { ...credentials, T3CODE_TROGON_NATS_URL: "ws://broker.example.org" },
      { ...credentials, T3CODE_TROGON_NATS_URL: "wss://user@localhost" },
      { T3CODE_TROGON_NATS_URL: "nats://user@localhost:4222" },
      { T3CODE_TROGON_NATS_URL: "tls://localhost:4222/path" },
      { T3CODE_TROGON_NATS_URL: "nats://localhost:4222#fragment" },
      { T3CODE_TROGON_NATS_URL: "nats://localhost:4222?option=1" },
      { ...local, T3CODE_TROGON_NATS_CREDS_PROVIDER: "work" },
      { ...local, T3CODE_TROGON_NATS_CREDS_REF: credentials.T3CODE_TROGON_NATS_CREDS_REF },
      { ...local, ...credentials, T3CODE_TROGON_NATS_CREDS_PROVIDER: "missing" },
    ]) {
      yield* optionsFor(env).pipe(Effect.flip);
    }
  }),
);

it.effect(
  "omits credentials and invalid endpoints from service status without resolving secrets",
  () =>
    Effect.gen(function* () {
      for (const endpoint of [
        "nats://user:password@broker.example.org:4222",
        "wss://broker.example.org/private-path",
        "wss://broker.example.org?token=private-token",
        "wss://broker.example.org#private-fragment",
      ]) {
        assert.deepEqual(
          yield* statusConfigurationFor({ ...credentials, T3CODE_TROGON_NATS_URL: endpoint }),
          { authentication: "secret-provider", credentialProvider: SecretProviderId.make("work") },
        );
      }
      assert.deepEqual(yield* statusConfigurationFor(remote), {
        endpoint: "nats://broker.example.org:4222",
        authentication: "incomplete",
      });
    }),
);

it("refuses broad or lossy pre-provisioned consumers", () => {
  const settings = {
    durable_name: "t3code_due_west",
    filter_subject: "t3code.due.v1.service.west.*",
    ack_policy: AckPolicy.Explicit,
  };
  assert.isTrue(acceptsConsumer(config, settings));
  assert.isFalse(
    acceptsConsumer(config, { ...settings, filter_subject: "t3code.due.v1.service.*.*" }),
  );
  assert.isFalse(
    acceptsConsumer(config, { ...settings, filter_subjects: ["t3code.due.v1.service.east.*"] }),
  );
  assert.isFalse(acceptsConsumer(config, { ...settings, ack_policy: AckPolicy.All }));
  assert.isFalse(acceptsConsumer(config, { ...settings, max_deliver: 1 }));
});

it.effect("maintains the delivery lease until the occurrence has committed", () =>
  Effect.gen(function* () {
    const { message, outcome } = fixture();
    message.headers.set("Trogon-Schedule-Id", "sch_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    message.headers.set("Trogon-Schedule-Occurrence-At", "2026-12-15T03:00:00.123999999Z");
    message.headers.set("Trogon-Schedule-Occurrence-Expired", "true");
    const commit = yield* Deferred.make<boolean>();
    const started = yield* Deferred.make<Delivery>();
    const processing = yield* handleDelivery(
      config,
      message,
      (delivery) =>
        Deferred.succeed(started, delivery).pipe(Effect.andThen(Deferred.await(commit))),
      1000,
    ).pipe(Effect.forkChild);
    assert.deepEqual(yield* Deferred.await(started), {
      subject: message.subject,
      scheduleId: "a".repeat(32),
      sequence: "18446744073709551615",
      at: "2026-12-15T03:00:00.123Z",
      expired: true,
    });
    yield* TestClock.adjust("1 second");
    assert.deepEqual(outcome, ["working"]);
    yield* Deferred.succeed(commit, true);
    yield* Fiber.join(processing);
    assert.deepEqual(outcome, ["working", "ack"]);
  }),
);

it.effect("defers retry on a failed write and leaves interrupted work unacknowledged", () =>
  Effect.gen(function* () {
    const { message, outcome } = fixture();
    yield* handleDelivery(config, message, () => Effect.fail("storage"), 1000);
    assert.deepEqual(outcome, ["nak:5000"]);
    const started = yield* Deferred.make<void>();
    const processing = yield* handleDelivery(
      config,
      message,
      () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      1000,
    ).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(processing);
    assert.deepEqual(outcome, ["nak:5000"]);
  }),
);

it.effect("terminates foreign, ambiguous or malformed deliveries without dispatch", () =>
  Effect.gen(function* () {
    const { message, outcome } = fixture();
    const unexpected = () => Effect.die("unexpected dispatch");
    yield* handleDelivery({ owner: "east" }, message, unexpected, 1000);
    message.headers.append("trogon-schedule-id", "b".repeat(32));
    yield* handleDelivery(config, message, unexpected, 1000);
    assert.deepEqual(outcome, ["term", "term"]);
    for (const [header, value] of [
      ["Id", "x".repeat(32)],
      ["Id", "sch_01ARZ3NDEKTSV4RRFFQ69G5FAV"],
      ["Id", `sch_${"a".repeat(32)}`],
      ["Occurrence-Sequence", "0"],
      ["Occurrence-Sequence", "18446744073709551616"],
      ["Occurrence-At", "2026-02-29T03:00:00Z"],
      ["Occurrence-Expired", "false"],
    ] as const) {
      const invalid = fixture();
      invalid.message.headers.set(`Trogon-Schedule-${header}`, value);
      yield* handleDelivery(config, invalid.message, unexpected, 1000);
      assert.deepEqual(invalid.outcome, ["term"], header);
    }
  }),
);
