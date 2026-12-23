import { AckPolicy, jetstream, type ConsumerConfig, type JsMsg } from "@nats-io/jetstream";
import {
  connect as connectNats,
  credsAuthenticator,
  Match,
  wsconnect,
  type NatsConnection,
  type NodeConnectionOptions,
  type WsConnectionOptions,
} from "@nats-io/transport-node";
import {
  ScheduledTaskError,
  type ScheduledTaskClockStatus,
} from "@t3tools/contracts/scheduledTask";
import { SecretReference } from "@t3tools/contracts/secretReference";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Env from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as Occurrence from "./Occurrence.ts";

export type Config = { readonly owner: string };

export type Delivery = {
  readonly subject: string;
  readonly scheduleId: string;
  readonly sequence: string;
  readonly at: string;
  readonly expired: boolean;
};

const error = (message: string) => new ScheduledTaskError({ message });
const validOwner = Schema.is(
  Schema.String.check(Schema.isPattern(/^(?:[A-Za-z0-9_-]{1,64}|~[A-Za-z0-9_-]{43})$/)),
);
const decodeEndpoint = Schema.decodeUnknownOption(
  Schema.URLFromString.check(
    Schema.makeFilter(
      (url) =>
        (url.protocol === "nats:" || url.protocol === "tls:" || url.protocol === "wss:") &&
        url.hostname !== "" &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.pathname === "" || url.pathname === "/"),
    ),
  ),
);

export const readConfig = Effect.gen(function* () {
  const backend = yield* Env.String("T3CODE_TASK_CLOCK").pipe(Env.withDefault("local"));
  if (backend === "local") return undefined;
  const owner = yield* Env.String("T3CODE_TROGON_OWNER").pipe(Env.withDefault(""));
  if (backend !== "trogon" || !validOwner(owner)) {
    return yield* error("Check T3CODE_TASK_CLOCK and T3CODE_TROGON_OWNER.");
  }
  return { owner };
}).pipe(
  Effect.catchTags({ ConfigError: () => error("Could not load the scheduler configuration.") }),
);

const decodeSecretReference = Schema.decodeUnknownOption(SecretReference);

export const readStatusConfiguration = Effect.gen(function* () {
  const endpoint = yield* Env.String("T3CODE_TROGON_NATS_URL").pipe(Env.withDefault(""));
  const decoded = decodeEndpoint(endpoint.trim());
  const provider = yield* Env.String("T3CODE_TROGON_NATS_CREDS_PROVIDER").pipe(Env.option);
  const reference = yield* Env.String("T3CODE_TROGON_NATS_CREDS_REF").pipe(Env.option);
  const credentials = decodeSecretReference({
    provider: Option.getOrUndefined(provider),
    reference: Option.getOrUndefined(reference),
  });
  const local =
    Option.isSome(decoded) && ["localhost", "127.0.0.1", "[::1]"].includes(decoded.value.hostname);
  const authentication = Option.isSome(credentials)
    ? "secret-provider"
    : local && Option.isNone(provider) && Option.isNone(reference)
      ? "none"
      : "incomplete";
  return {
    ...(Option.isSome(decoded)
      ? { endpoint: `${decoded.value.protocol}//${decoded.value.host}` }
      : {}),
    authentication,
    ...(Option.isSome(credentials) ? { credentialProvider: credentials.value.provider } : {}),
  } satisfies NonNullable<Extract<ScheduledTaskClockStatus, { kind: "trogon" }>["configuration"]>;
}).pipe(
  Effect.catchTags({
    ConfigError: () => Effect.succeed({ authentication: "incomplete" as const }),
  }),
);

export const UNREADABLE_CREDENTIALS =
  "Could not resolve the scheduler credentials. Check Settings → Secrets.";

export const connectionOptions = Effect.gen(function* () {
  const endpoint = yield* Env.String("T3CODE_TROGON_NATS_URL").pipe(Env.withDefault(""));
  const decoded = decodeEndpoint(endpoint.trim());
  if (Option.isNone(decoded)) {
    return yield* error("Set T3CODE_TROGON_NATS_URL to a NATS endpoint without credentials.");
  }

  const url = decoded.value;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const options: NodeConnectionOptions | WsConnectionOptions =
    url.protocol === "wss:"
      ? { servers: url.href, wssOnly: true, ignoreClusterUpdates: true }
      : {
          servers: url.host,
          ...(local && url.protocol === "nats:" ? { ignoreClusterUpdates: true } : { tls: {} }),
        };
  const provider = yield* Env.String("T3CODE_TROGON_NATS_CREDS_PROVIDER").pipe(Env.option);
  const reference = yield* Env.String("T3CODE_TROGON_NATS_CREDS_REF").pipe(Env.option);
  if (local && Option.isNone(provider) && Option.isNone(reference)) return options;

  const credentials = decodeSecretReference({
    provider: Option.getOrUndefined(provider),
    reference: Option.getOrUndefined(reference),
  });
  if (Option.isNone(credentials)) {
    return yield* error(
      "Set both T3CODE_TROGON_NATS_CREDS_PROVIDER and T3CODE_TROGON_NATS_CREDS_REF.",
    );
  }
  const resolver = yield* SecretResolver;
  const value = yield* requireSettingsSecret(resolver, credentials.value).pipe(
    // The resolver caches an unreadable value, so a retry would never ask the provider again.
    Effect.tapError(() => resolver.invalidate([credentials.value])),
    Effect.mapError(() => error(UNREADABLE_CREDENTIALS)),
  );
  // The NATS parser expects a newline after the last delimiter, which secret providers may trim.
  const bytes = new TextEncoder().encode(value.replaceAll("\r\n", "\n").trimEnd() + "\n");
  return { ...options, authenticator: credsAuthenticator(bytes) };
}).pipe(
  Effect.catchTags({
    ConfigError: () => error("Could not load the scheduler connection settings."),
  }),
);

export const connect = Effect.fn("Trogon.connect")(function* ({ owner }: Config) {
  if (!validOwner(owner)) return yield* error("Invalid scheduler owner.");
  const options = yield* connectionOptions;
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => {
        const settings = { ...options, name: `t3code_due_${owner}`, timeout: 5_000 };
        return "wssOnly" in settings ? wsconnect(settings) : connectNats(settings);
      },
      catch: () => error("Could not connect to the scheduler."),
    }),
    (nc) => Effect.promise(() => nc.close()),
  );
});

const prefix = (owner: string) => `t3code.due.v1.service.${owner}.`;

export function acceptsConsumer({ owner }: Config, config: Partial<ConsumerConfig>): boolean {
  const filters = config.filter_subjects ?? [];
  const expected = `${prefix(owner)}*`;
  return (
    config.durable_name === `t3code_due_${owner}` &&
    !config.deliver_subject &&
    config.ack_policy === AckPolicy.Explicit &&
    (config.max_deliver ?? -1) === -1 &&
    (config.filter_subject === expected
      ? filters.length === 0
      : !config.filter_subject && filters.length === 1 && filters[0] === expected)
  );
}

type Message = Pick<JsMsg, "subject" | "headers" | "ack" | "nak" | "term" | "working">;
type OnDelivery<E, R> = (delivery: Delivery) => Effect.Effect<boolean, E, R>;

const validSubjectToken = Schema.is(Schema.String.check(Schema.isPattern(/^[^\s.*>]+$/)));
const decodeHeaders = Schema.decodeUnknownOption(
  Schema.Struct({
    scheduleId: Schema.Tuple([Occurrence.ScheduleId]),
    sequence: Schema.Tuple([Occurrence.Sequence]),
    at: Schema.Tuple([Occurrence.Instant]),
    expired: Schema.Union([Schema.Tuple([]), Schema.Tuple([Schema.Literal("true")])]),
  }),
);

function parse({ owner }: Config, { subject, headers }: Message): Delivery | undefined {
  const expected = prefix(owner);
  if (
    !headers ||
    !subject.startsWith(expected) ||
    !validSubjectToken(subject.slice(expected.length))
  )
    return undefined;
  const header = (name: string) => headers.values(`Trogon-Schedule-${name}`, Match.IgnoreCase);
  const decoded = decodeHeaders({
    scheduleId: header("Id"),
    sequence: header("Occurrence-Sequence"),
    at: header("Occurrence-At"),
    expired: header("Occurrence-Expired"),
  });
  if (Option.isNone(decoded)) return undefined;
  const { scheduleId, sequence, at, expired } = decoded.value;
  return {
    subject,
    scheduleId: scheduleId[0],
    sequence: String(sequence[0]),
    at: DateTime.formatIso(at[0]),
    expired: expired.length === 1,
  };
}

export const handleDelivery = Effect.fnUntraced(function* <E, R>(
  config: Config,
  message: Message,
  onDelivery: OnDelivery<E, R>,
  heartbeatMs: number,
) {
  const delivery = parse(config, message);
  if (!delivery) {
    yield* Effect.logWarning("Terminating an invalid scheduler delivery.");
    message.term();
    return;
  }
  const heartbeat = Effect.sleep(heartbeatMs).pipe(
    Effect.map(() => message.working()),
    Effect.forever,
  );
  const committed = yield* onDelivery(delivery).pipe(
    Effect.raceFirst(heartbeat),
    Effect.catch(() => Effect.logWarning("Retrying a scheduler delivery.").pipe(Effect.as(false))),
  );
  if (committed) message.ack();
  else message.nak(5_000);
});

export const consume = Effect.fn("Trogon.consume")(function* <E, R>(
  nc: NatsConnection,
  config: Config,
  onDelivery: OnDelivery<E, R>,
) {
  const { consumer, settings } = yield* Effect.tryPromise({
    try: async () => {
      const consumer = await jetstream(nc).consumers.get(
        "T3CODE_DUE",
        `t3code_due_${config.owner}`,
      );
      return { consumer, settings: (await consumer.info(true)).config };
    },
    catch: () => error("Could not open the scheduler consumer."),
  });
  if (!acceptsConsumer(config, settings)) {
    return yield* error(
      "Expected an owner-filtered durable pull consumer with explicit acknowledgements and unlimited redelivery.",
    );
  }
  const heartbeatMs = Math.max(1, Math.floor((settings.ack_wait ?? 30_000_000_000) / 3_000_000));
  const permits = yield* RcMap.make({ lookup: (_subject: string) => Semaphore.make(1) });
  const dispatch = (delivery: Delivery) =>
    RcMap.get(permits, delivery.subject).pipe(
      Effect.flatMap((permit) => permit.withPermit(onDelivery(delivery))),
      Effect.scoped,
    );
  const next = Effect.tryPromise({
    try: () => consumer.next(),
    catch: () => error("Scheduler delivery interrupted."),
  });
  return yield* Stream.fromEffectRepeat(next).pipe(
    Stream.mapEffect(
      (message) => (message ? handleDelivery(config, message, dispatch, heartbeatMs) : Effect.void),
      { concurrency: 8, unordered: true },
    ),
    Stream.runDrain,
    Effect.andThen(Effect.fail(error("Scheduler consumer closed."))),
  );
}, Effect.scoped);
