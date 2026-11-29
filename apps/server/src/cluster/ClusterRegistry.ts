// @effect-diagnostics nodeBuiltinImport:off -- the registry credentials live in the user's home, which Effect's Path does not expose.
import * as NodeOS from "node:os";

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
 * The shared host registry (gils-hosts, gils-studio/home#290): heartbeats, fenced leases and
 * state blobs. URL and token from `T3CODE_CLUSTER_REGISTRY_URL`/`_TOKEN`, else `~/.gils-hosts/`;
 * a token alone means the Gils registry. Without a token the server runs alone.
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
// No host had `~/.gils-hosts/url`, so the cluster sat disabled everywhere (gils-studio/home#508).
const DEFAULT_REGISTRY_URL = "https://gils-hosts.gils.workers.dev";

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const configDir = path.join(NodeOS.homedir(), ".gils-hosts");
  const setting = (env: string | undefined, file: string) =>
    env?.trim()
      ? Effect.succeed(env.trim())
      : fs.readFileString(path.join(configDir, file)).pipe(
          Effect.map((text) => text.trim()),
          Effect.orElseSucceed(() => ""),
        );
  const configuredUrl = (yield* setting(
    Option.getOrUndefined(yield* Config.String("T3CODE_CLUSTER_REGISTRY_URL").pipe(Config.option)),
    "url",
  )).replace(/\/+$/, "");
  const token = yield* setting(
    Option.getOrUndefined(
      yield* Config.String("T3CODE_CLUSTER_REGISTRY_TOKEN").pipe(Config.option),
    ),
    "token",
  );
  if (token === "") return ClusterRegistry.of({ client: Option.none() });
  const url = configuredUrl === "" ? DEFAULT_REGISTRY_URL : configuredUrl;

  const send = <S extends Schema.Top>(
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    schema: S,
  ) =>
    request.pipe(
      HttpClientRequest.bearerToken(token),
      http.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((cause) => new ClusterRegistryError({ operation, cause })),
    );
  const post = (route: string, body: unknown) =>
    HttpClientRequest.post(`${url}${route}`).pipe(
      HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
    );

  return ClusterRegistry.of({
    client: Option.some({
      heartbeat: (host, info) =>
        send("heartbeat", post("/heartbeat", { host, info }), Schema.Unknown).pipe(Effect.asVoid),
      hosts: send("hosts", HttpClientRequest.get(`${url}/hosts`), Hosts),
      leases: send("leases", HttpClientRequest.get(`${url}/leases`), Leases).pipe(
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
        HttpClientRequest.get(`${url}/state/${encodeURIComponent(name)}`).pipe(
          HttpClientRequest.bearerToken(token),
          http.execute,
          Effect.flatMap((response) =>
            response.status === 404
              ? Effect.succeedNone
              : HttpClientResponse.schemaBodyJson(State)(response).pipe(
                  Effect.map((state) => Option.some(state.data)),
                ),
          ),
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.mapError((cause) => new ClusterRegistryError({ operation: "read state", cause })),
        ),
      writeState: (name, holder, fence, data) =>
        HttpClientRequest.put(`${url}/state/${encodeURIComponent(name)}`).pipe(
          HttpClientRequest.setBody(
            HttpBody.text(JSON.stringify({ holder, fence, data }), "application/json"),
          ),
          HttpClientRequest.bearerToken(token),
          http.execute,
          Effect.flatMap((response) =>
            response.status === 200
              ? Effect.void
              : Effect.fail(`registry answered ${response.status}`),
          ),
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.mapError((cause) => new ClusterRegistryError({ operation: "write state", cause })),
        ),
    }),
  });
});

export const layer = Layer.effect(ClusterRegistry, make);
