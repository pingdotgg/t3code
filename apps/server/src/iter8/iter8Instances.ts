// @effect-diagnostics nodeBuiltinImport:off - the probes need Unix sockets and a caller-set Host header.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export interface Iter8InstanceHome {
  readonly id: string;
  readonly label: string;
  readonly home: string;
  readonly dbPath: string;
}

export const discoverIter8Homes = Effect.fn("Iter8Instances.discover")(function* (input: {
  readonly home: string;
  readonly iter8Home: string | undefined;
}): Effect.fn.Return<ReadonlyArray<Iter8InstanceHome>, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(input.home).pipe(Effect.orElseSucceed(() => []));
  const candidates = [];
  if (input.iter8Home) candidates.push(input.iter8Home);
  candidates.push(path.join(input.home, ".iter8"));
  for (const name of names.filter((name) => name.startsWith(".iter8-")).sort()) {
    const candidate = path.join(input.home, name);
    const db = yield* fs.stat(path.join(candidate, "iter8.db")).pipe(Effect.option);
    if (Option.isSome(db) && db.value.type === "File") candidates.push(candidate);
  }

  const instances = new Map<string, Iter8InstanceHome>();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const home = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
    if (instances.has(home)) continue;
    instances.set(home, {
      id: NodeCrypto.createHash("sha256").update(home).digest("hex").slice(0, 16),
      label: path.basename(home),
      home,
      dbPath: path.join(home, "iter8.db"),
    });
  }
  return [...instances.values()];
});

export interface Iter8ServiceStatus {
  readonly pool: readonly number[];
  readonly machineId: string;
}

const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const ServiceStatus = Schema.Struct({
  pool: Schema.Array(Port),
  machineId: Schema.String.check(Schema.isNonEmpty()),
});
const PageIdentity = Schema.Struct({
  machineId: Schema.String,
  pageId: Schema.String,
});
const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(ServiceStatus));
const decodeIdentity = Schema.decodeUnknownOption(Schema.fromJsonString(PageIdentity));
const StatusRequest = Schema.Struct({
  identities: Schema.Tuple([]),
  owner: Schema.Null,
});
const encodeStatusRequest = Schema.encodeSync(Schema.fromJsonString(StatusRequest));
const REQUEST_TIMEOUT = Duration.seconds(5);

const requestText = (options: NodeHttp.RequestOptions, payload?: string) =>
  Effect.callback<string | null>((resume, signal) => {
    const unavailable = () => resume(Effect.succeed(null));
    try {
      const request = NodeHttp.request({ ...options, signal, agent: false }, (response) => {
        response.once("error", unavailable);
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          response.destroy();
          unavailable();
          return;
        }
        const chunks: Array<Buffer> = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))));
      });
      request.once("error", unavailable);
      request.end(payload);
    } catch {
      unavailable();
    }
  }).pipe(Effect.timeoutOrElse({ duration: REQUEST_TIMEOUT, orElse: () => Effect.succeed(null) }));

export const probeIter8Service = Effect.fn("Iter8Instances.probeService")(function* (
  home: Iter8InstanceHome,
): Effect.fn.Return<Iter8ServiceStatus | null> {
  const payload = encodeStatusRequest({ identities: [], owner: null });
  const text = yield* requestText(
    {
      socketPath: NodePath.join(home.home, "control.sock"),
      method: "POST",
      path: "/status",
      headers: { "content-type": "application/json" },
    },
    payload,
  );
  return text === null ? null : Option.getOrNull(decodeStatus(text));
});

export const pageServedBy = Effect.fn("Iter8Instances.pageServedBy")(function* (input: {
  readonly status: Iter8ServiceStatus;
  readonly pageId: string;
  readonly port: number;
  readonly token: string;
}) {
  const { status, pageId, port, token } = input;
  if (!status.pool.includes(port)) return false;

  const pageHost = `${pageId}.localhost:${port}`;
  const text = yield* requestText({
    host: "127.0.0.1",
    port,
    method: "GET",
    path: "/__iter8/whoami",
    headers: { host: pageHost, origin: `http://${pageHost}`, "x-iter8-token": token },
  });
  if (text === null) return false;
  const identity = decodeIdentity(text);
  return (
    Option.isSome(identity) &&
    identity.value.machineId === status.machineId &&
    identity.value.pageId === pageId
  );
});
