import type { EnvironmentId } from "@t3tools/contracts";
import { Y3ConnectHost, type Y3ConnectBindRequest } from "@t3tools/contracts/y3Connect";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

const CODE_LIFETIME_MS = 10 * 60 * 1_000;
const decodeHost = Schema.decodeUnknownEffect(Y3ConnectHost);

class EnrollmentDenied extends Schema.TaggedError<
  EnrollmentDenied,
  { readonly brand: unique symbol }
>()("EnrollmentDenied", {}) {}

export class HostBindings extends Context.Service<
  HostBindings,
  {
    readonly issueCode: (route?: Y3ConnectHost) => Effect.Effect<string, SqlError>;
    readonly bind: (
      input: Y3ConnectBindRequest,
      route?: Y3ConnectHost | null,
    ) => Effect.Effect<Y3ConnectHost | null, SqlError>;
    readonly findHost: (hostToken: string) => Effect.Effect<Y3ConnectHost | null, SqlError>;
    readonly revokeHost: (environmentId: EnvironmentId) => Effect.Effect<void, SqlError>;
  }
>()("@t3tools/y3-connect/HostBindings") {}

const digest = (value: string) =>
  Effect.promise(async () =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toHex(),
  );

interface RouteRow {
  readonly environmentId: string | null;
  readonly routeId: string | null;
  readonly publicBaseUrl: string | null;
}

const toHost = (row: RouteRow) =>
  decodeHost({
    environmentId: row.environmentId,
    ...(row.routeId === null ? {} : { routeId: row.routeId }),
    ...(row.publicBaseUrl === null ? {} : { publicBaseUrl: row.publicBaseUrl }),
  }).pipe(Effect.orDie);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS y3_binding_codes (
      digest TEXT PRIMARY KEY NOT NULL,
      expires_at INTEGER NOT NULL,
      environment_id TEXT,
      route_id TEXT,
      public_base_url TEXT
    ) STRICT`;
      yield* sql`CREATE TABLE IF NOT EXISTS y3_hosts (
      environment_id TEXT PRIMARY KEY NOT NULL,
      token_digest TEXT NOT NULL UNIQUE,
      route_id TEXT,
      public_base_url TEXT
    ) STRICT`;
      const codes = yield* sql<{ name: string }>`PRAGMA table_info(y3_binding_codes)`;
      const hosts = yield* sql<{ name: string }>`PRAGMA table_info(y3_hosts)`;
      if (!codes.some(({ name }) => name === "environment_id"))
        yield* sql`ALTER TABLE y3_binding_codes ADD COLUMN environment_id TEXT`;
      if (!codes.some(({ name }) => name === "route_id"))
        yield* sql`ALTER TABLE y3_binding_codes ADD COLUMN route_id TEXT`;
      if (!codes.some(({ name }) => name === "public_base_url"))
        yield* sql`ALTER TABLE y3_binding_codes ADD COLUMN public_base_url TEXT`;
      if (!hosts.some(({ name }) => name === "route_id"))
        yield* sql`ALTER TABLE y3_hosts ADD COLUMN route_id TEXT`;
      if (!hosts.some(({ name }) => name === "public_base_url"))
        yield* sql`ALTER TABLE y3_hosts ADD COLUMN public_base_url TEXT`;
    }),
  );

  const issueCode = Effect.fn("Y3Connect.issueCode")(function* (route?: Y3ConnectHost) {
    const code = crypto.getRandomValues(new Uint8Array(16)).toHex();
    const codeDigest = yield* digest(code);
    const now = yield* Clock.currentTimeMillis;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM y3_binding_codes WHERE expires_at <= ${now}`;
        yield* sql`INSERT INTO y3_binding_codes (digest, expires_at, environment_id, route_id, public_base_url)
        VALUES (${codeDigest}, ${now + CODE_LIFETIME_MS}, ${route?.environmentId ?? null}, ${route?.routeId ?? null}, ${route?.publicBaseUrl ?? null})`;
      }),
    );
    return code;
  });

  const bind = Effect.fn("Y3Connect.bind")(function* (
    input: Y3ConnectBindRequest,
    route?: Y3ConnectHost | null,
  ) {
    if (route && route.environmentId !== input.environmentId) return null;
    const matchesRoute = (row: RouteRow) =>
      route === undefined ||
      (row.routeId === null && row.publicBaseUrl === null
        ? route?.routeId === undefined
        : route !== null &&
          (row.routeId ?? undefined) === route.routeId &&
          row.publicBaseUrl === route.publicBaseUrl);
    const codeDigest = yield* digest(input.bindingCode);
    const tokenDigest = yield* digest(input.hostToken);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [matching] = yield* sql<RouteRow>`SELECT environment_id AS environmentId,
            route_id AS routeId, public_base_url AS publicBaseUrl FROM y3_hosts
            WHERE environment_id = ${input.environmentId} AND token_digest = ${tokenDigest}`;
          if (matching && matchesRoute(matching)) return yield* toHost(matching);

          const now = yield* Clock.currentTimeMillis;
          const [consumed] = yield* sql<RouteRow>`DELETE FROM y3_binding_codes
            WHERE digest = ${codeDigest} AND expires_at > ${now}
              AND (environment_id IS NULL OR environment_id = ${input.environmentId})
            RETURNING environment_id AS environmentId, route_id AS routeId, public_base_url AS publicBaseUrl`;
          if (!consumed || !matchesRoute(consumed)) return yield* new EnrollmentDenied();

          const [inserted] =
            yield* sql<RouteRow>`INSERT INTO y3_hosts (environment_id, token_digest, route_id, public_base_url)
            VALUES (${input.environmentId}, ${tokenDigest}, ${consumed.routeId}, ${consumed.publicBaseUrl ?? route?.publicBaseUrl ?? null})
            ON CONFLICT DO NOTHING
            RETURNING environment_id AS environmentId, route_id AS routeId, public_base_url AS publicBaseUrl`;
          if (!inserted) return yield* new EnrollmentDenied();
          return yield* toHost(inserted);
        }),
      )
      .pipe(Effect.catchTags({ EnrollmentDenied: () => Effect.succeed(null) }));
  });

  const findHost = Effect.fn("Y3Connect.findHost")(function* (token: string) {
    const tokenDigest = yield* digest(token);
    const [row] = yield* sql<RouteRow>`SELECT environment_id AS environmentId,
      route_id AS routeId, public_base_url AS publicBaseUrl FROM y3_hosts WHERE token_digest = ${tokenDigest}`;
    return row === undefined ? null : yield* toHost(row);
  });

  const revokeHost = Effect.fn("Y3Connect.revokeHost")(function* (environmentId: EnvironmentId) {
    yield* sql`DELETE FROM y3_hosts WHERE environment_id = ${environmentId}`;
  });

  return HostBindings.of({ issueCode, bind, findHost, revokeHost });
});

export const layer = Layer.effect(HostBindings, make);
