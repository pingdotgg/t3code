// @effect-diagnostics nodeBuiltinImport:off -- the registry credentials live in the user's home, which Effect's Path does not expose.
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { RegistryHost, RegistryLease } from "./clusterModel.ts";

export class ClusterRegistryError extends Schema.TaggedError<ClusterRegistryError>()(
  "ClusterRegistryError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Host registry ${this.operation} failed.`;
  }
}

const Hosts = Schema.Struct({
  now: Schema.Number,
  hosts: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      lastSeen: Schema.Number,
      alive: Schema.Boolean,
      info: Schema.Unknown,
    }),
  ),
});
const Lease = Schema.Struct({
  name: Schema.String,
  holder: Schema.String,
  fence: Schema.Number,
  expiresAt: Schema.Number,
});
const Leases = Schema.Struct({ now: Schema.Number, leases: Schema.Array(Lease) });
const Acquire = Schema.Struct({ ok: Schema.Boolean, lease: Lease });
const State = Schema.Struct({
  data: Schema.Unknown,
  savedAt: Schema.Number,
  holder: Schema.String,
});

export interface RegistryLeaseGrant {
  readonly ok: boolean;
  readonly holder: string;
  readonly fence: number;
}

/**
 * The shared host registry (gils-studio/home#290). URL and token from
 * `T3CODE_CLUSTER_REGISTRY_URL`/`_TOKEN`, else `~/.gils-hosts/`, re-read every SETTINGS_TTL so a
 * moved registry or rotated token needs no restart. Without both at start the server runs alone.
 */
export class ClusterRegistry extends Context.Service<
  ClusterRegistry,
  {
    readonly client: Option.Option<{
      readonly heartbeat: (
        host: string,
        info: unknown,
      ) => Effect.Effect<void, ClusterRegistryError>;
      readonly hosts: Effect.Effect<
        { readonly now: number; readonly hosts: ReadonlyArray<RegistryHost> },
        ClusterRegistryError
      >;
      /**
       * The last host list `hosts` read, with when (this machine's clock): readers that only follow
       * the cluster use it instead of spending another request of the shared budget.
       */
      readonly lastHosts: Effect.Effect<
        Option.Option<{
          readonly at: number;
          readonly now: number;
          readonly hosts: ReadonlyArray<RegistryHost>;
        }>
      >;
      readonly leases: Effect.Effect<ReadonlyArray<RegistryLease>, ClusterRegistryError>;
      readonly acquire: (
        name: string,
        holder: string,
        ttlSec: number,
      ) => Effect.Effect<RegistryLeaseGrant, ClusterRegistryError>;
      readonly readState: (
        name: string,
      ) => Effect.Effect<Option.Option<unknown>, ClusterRegistryError>;
      readonly writeState: (
        name: string,
        holder: string,
        fence: number,
        data: unknown,
      ) => Effect.Effect<void, ClusterRegistryError>;
    }>;
  }
>()("t3/cluster/ClusterRegistry") {}

const REQUEST_TIMEOUT = Duration.seconds(10);
/** How long a read of `~/.gils-hosts/{url,token}` is reused before the files are read again. */
export const SETTINGS_TTL = Duration.minutes(1);

interface RegistrySettings {
  readonly url: string;
  readonly token: string;
}

export const makeFromDir = Effect.fn("ClusterRegistry.makeFromDir")(function* (configDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const envUrl = Option.getOrUndefined(
    yield* Config.String("T3CODE_CLUSTER_REGISTRY_URL").pipe(Config.option),
  );
  const envToken = Option.getOrUndefined(
    yield* Config.String("T3CODE_CLUSTER_REGISTRY_TOKEN").pipe(Config.option),
  );
  const setting = (env: string | undefined, file: string) =>
    env?.trim()
      ? Effect.succeed(env.trim())
      : fs.readFileString(path.join(configDir, file)).pipe(
          Effect.map((text) => text.trim()),
          Effect.orElseSucceed(() => ""),
        );
  const readSettings: Effect.Effect<RegistrySettings> = Effect.all({
    url: setting(envUrl, "url").pipe(Effect.map((url) => url.replace(/\/+$/, ""))),
    token: setting(envToken, "token"),
  });

  const initial = yield* readSettings;
  if (initial.url === "" || initial.token === "") {
    return ClusterRegistry.of({ client: Option.none() });
  }
  const cache = yield* Ref.make({ settings: initial, readAt: yield* Clock.currentTimeMillis });
  const settings = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(cache);
    if (now - cached.readAt < Duration.toMillis(SETTINGS_TTL)) return cached.settings;
    const next = yield* readSettings;
    yield* Ref.set(cache, { settings: next, readAt: now });
    return next;
  });

  /** Runs one call against the current URL and token. */
  const call = Effect.fn("ClusterRegistry.call")(function* <A>(
    operation: string,
    build: (url: string) => HttpClientRequest.HttpClientRequest,
    handle: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, unknown>,
  ) {
    const { url, token } = yield* settings;
    if (url === "" || token === "") {
      return yield* new ClusterRegistryError({
        operation,
        cause: "no registry URL or token configured",
      });
    }
    return yield* build(url).pipe(
      HttpClientRequest.bearerToken(token),
      http.execute,
      Effect.flatMap(handle),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((cause) => new ClusterRegistryError({ operation, cause })),
    );
  });
  const send = <A, I>(
    operation: string,
    build: (url: string) => HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
  ) => call(operation, build, HttpClientResponse.schemaBodyJson(schema));
  const post = (route: string, body: unknown) => (url: string) =>
    HttpClientRequest.post(`${url}${route}`).pipe(
      HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
    );

  const lastHosts = yield* Ref.make<
    Option.Option<{
      readonly at: number;
      readonly now: number;
      readonly hosts: ReadonlyArray<RegistryHost>;
    }>
  >(Option.none());

  return ClusterRegistry.of({
    client: Option.some({
      heartbeat: (host, info) =>
        send("heartbeat", post("/heartbeat", { host, info }), Schema.Unknown).pipe(Effect.asVoid),
      hosts: send("hosts", (url) => HttpClientRequest.get(`${url}/hosts`), Hosts).pipe(
        Effect.tap((listed) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((at) =>
              Ref.set(lastHosts, Option.some({ at, now: listed.now, hosts: listed.hosts })),
            ),
          ),
        ),
      ),
      lastHosts: Ref.get(lastHosts),
      leases: send("leases", (url) => HttpClientRequest.get(`${url}/leases`), Leases).pipe(
        Effect.map((result) => result.leases),
      ),
      acquire: (name, holder, ttlSec) =>
        send("lease", post("/lease/acquire", { name, holder, ttlSec }), Acquire).pipe(
          Effect.map((result) => ({
            ok: result.ok,
            holder: result.lease.holder,
            fence: result.lease.fence,
          })),
        ),
      readState: (name) =>
        call(
          "read state",
          (url) => HttpClientRequest.get(`${url}/state/${encodeURIComponent(name)}`),
          (response) =>
            response.status === 404
              ? Effect.succeedNone
              : HttpClientResponse.schemaBodyJson(State)(response).pipe(
                  Effect.map((state) => Option.some(state.data)),
                ),
        ),
      writeState: (name, holder, fence, data) =>
        call(
          "write state",
          (url) =>
            HttpClientRequest.put(`${url}/state/${encodeURIComponent(name)}`).pipe(
              HttpClientRequest.setBody(
                HttpBody.text(JSON.stringify({ holder, fence, data }), "application/json"),
              ),
            ),
          (response) =>
            response.status === 200
              ? Effect.void
              : Effect.fail(`registry answered ${response.status}`),
        ),
    }),
  });
});

export const layer = Layer.effect(
  ClusterRegistry,
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return yield* makeFromDir(path.join(NodeOS.homedir(), ".gils-hosts"));
  }),
);
