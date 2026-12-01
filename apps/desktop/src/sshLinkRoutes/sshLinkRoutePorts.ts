import * as NetService from "@t3tools/shared/Net";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const PORT_RANGE_START = 20_000;
const PORT_RANGE_SIZE = 40_000;
const LOCAL_PORT_RETRIES = 20;
const PREVIOUS_PORTS_KEPT = 50;

const RoutePortsSchema = Schema.Struct({
  localPort: Schema.Int,
  remotePort: Schema.Int,
  previousLocalPorts: Schema.Array(Schema.Int),
  previousRemotePorts: Schema.Array(Schema.Int),
});
type RoutePorts = typeof RoutePortsSchema.Type;

const DocumentSchema = Schema.Struct({
  enabled: Schema.Boolean,
  routes: Schema.Record(Schema.String, RoutePortsSchema),
});
type Document = typeof DocumentSchema.Type;

const decodeJson = Schema.decodeEffect(fromLenientJson(Schema.Unknown));
const decodeDocument = Schema.decodeUnknownEffect(DocumentSchema);
const encodeDocument = Schema.encodeEffect(fromLenientJson(DocumentSchema));

const EMPTY_ENABLED: Document = { enabled: true, routes: {} };
const EMPTY_DISABLED: Document = { enabled: false, routes: {} };

/** FNV-1a (32-bit) of the seed, mapped into 20000–59999. */
export function candidatePort(seed: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(seed)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return PORT_RANGE_START + (hash % PORT_RANGE_SIZE);
}

function nextPort(port: number): number {
  const offset = (port - PORT_RANGE_START + 1) % PORT_RANGE_SIZE;
  return PORT_RANGE_START + ((offset + PORT_RANGE_SIZE) % PORT_RANGE_SIZE);
}

const appendPrevious = (previous: ReadonlyArray<number>, port: number) =>
  [...previous, port].slice(-PREVIOUS_PORTS_KEPT);

const loadDocument = Effect.fn("SshLinkRoutes.loadPorts")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  // A file that exists but cannot be read or decoded fails closed, so routes stay off.
  // The cause stays out of the log: a decode error echoes the file's contents.
  const failClosed = (reason: "unreadable" | "invalid-json" | "invalid-schema") =>
    Effect.logWarning("ssh.linkRoute.store.unreadable", { filePath, reason }).pipe(
      Effect.as(EMPTY_DISABLED),
    );
  return yield* fileSystem.readFileString(filePath).pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        cause.reason._tag === "NotFound" ? Effect.succeed(EMPTY_ENABLED) : failClosed("unreadable"),
      onSuccess: (contents) =>
        decodeJson(contents).pipe(
          Effect.matchEffect({
            onFailure: () => failClosed("invalid-json"),
            onSuccess: (json) =>
              decodeDocument(json).pipe(Effect.catch(() => failClosed("invalid-schema"))),
          }),
        ),
    }),
  );
});

const writeDocument = Effect.fn("SshLinkRoutes.writePorts")(function* (
  filePath: string,
  document: Document,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const encoded = yield* encodeDocument(document);
  const tempPath = `${filePath}.${process.pid}.tmp`;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem
    .writeFileString(tempPath, `${encoded}\n`)
    .pipe(
      Effect.andThen(fileSystem.rename(tempPath, filePath)),
      Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    );
});

export const makeSshLinkRoutePortsStore = Effect.fn("SshLinkRoutes.makePortsStore")(
  function* (input: {
    readonly filePath: string;
    readonly launcherId: Effect.Effect<string | null>;
  }) {
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const net = yield* NetService.NetService;
    const lock = yield* Semaphore.make(1);
    let document = yield* loadDocument(input.filePath);
    // What the next launch would load; a failed disable leaves it ahead of `document.enabled`.
    let savedEnabled = document.enabled;

    const listenablePort = Effect.fnUntraced(function* (start: number) {
      let port = start;
      for (let retry = 0; retry <= LOCAL_PORT_RETRIES; retry++) {
        if (yield* net.canListenOnHost(port, "127.0.0.1")) return port;
        port = nextPort(port);
      }
      return start;
    });

    const allocate = Effect.fnUntraced(function* (routeKey: string) {
      const launcherId = (yield* input.launcherId) ?? "";
      const ports: RoutePorts = {
        localPort: yield* listenablePort(candidatePort(`${launcherId}|${routeKey}|local`)),
        remotePort: candidatePort(`${launcherId}|${routeKey}|remote`),
        previousLocalPorts: [],
        previousRemotePorts: [],
      };
      return ports;
    });

    const existingOrAllocate = (current: Document, routeKey: string) => {
      const existing: RoutePorts | undefined = current.routes[routeKey];
      return existing === undefined ? allocate(routeKey) : Effect.succeed(existing);
    };

    const withRoute = (current: Document, routeKey: string, ports: RoutePorts): Document => ({
      ...current,
      routes: { ...current.routes, [routeKey]: ports },
    });

    const write = (next: Document) =>
      writeDocument(input.filePath, next).pipe(
        Effect.provide(context),
        Effect.tap(() =>
          Effect.sync(() => {
            savedEnabled = next.enabled;
          }),
        ),
      );

    // One in-memory copy behind one lock: concurrent moves and toggles never lose each other's write.
    // A port that fails to persist is still used; a later write or the next allocation recovers it.
    const updatePorts = <A>(
      change: (current: Document) => Effect.Effect<readonly [A, Document]>,
    ): Effect.Effect<A> =>
      lock.withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const [result, next] = yield* change(document);
            if (next !== document) {
              yield* write(next).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("ssh.linkRoute.store.writeFailed", {
                    filePath: input.filePath,
                    cause,
                  }),
                ),
              );
              document = next;
            }
            return result;
          }),
        ),
      );

    const movePort = (routeKey: string, side: "local" | "remote") =>
      updatePorts((current) =>
        existingOrAllocate(current, routeKey).pipe(
          Effect.flatMap((ports) =>
            side === "local"
              ? listenablePort(nextPort(ports.localPort)).pipe(
                  Effect.map((localPort): RoutePorts => ({
                    ...ports,
                    localPort,
                    previousLocalPorts: appendPrevious(ports.previousLocalPorts, ports.localPort),
                  })),
                )
              : Effect.succeed<RoutePorts>({
                  ...ports,
                  remotePort: nextPort(ports.remotePort),
                  previousRemotePorts: appendPrevious(ports.previousRemotePorts, ports.remotePort),
                }),
          ),
          Effect.map((moved) => [moved, withRoute(current, routeKey, moved)] as const),
        ),
      );

    return {
      enabled: Effect.sync(() => document.enabled),
      savedEnabled: Effect.sync(() => savedEnabled),
      // Disabling fails closed: routes stop even when the flag cannot be saved.
      setEnabled: (enabled: boolean) =>
        lock.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (document.enabled === enabled && savedEnabled === enabled) return;
              const next = { ...document, enabled };
              const written = yield* Effect.exit(write(next));
              if (Exit.isSuccess(written) || !enabled) document = next;
              return yield* written;
            }),
          ),
        ),
      ports: (routeKey: string) =>
        updatePorts((current) => {
          const existing: RoutePorts | undefined = current.routes[routeKey];
          return existing === undefined
            ? allocate(routeKey).pipe(
                Effect.map((ports) => [ports, withRoute(current, routeKey, ports)] as const),
              )
            : Effect.succeed([existing, current] as const);
        }),
      moveLocalPort: (routeKey: string) => movePort(routeKey, "local"),
      moveRemotePort: (routeKey: string) => movePort(routeKey, "remote"),
    };
  },
);
