import * as NodeNet from "node:net";

import {
  PreviewPublicShareError,
  type DiscoveredLocalServer,
  type PreviewPublicShareInput,
  type PreviewPublicShareResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";
import * as PortScanner from "./PortScanner.ts";

/**
 * NetBird's proxy reaches a peer only on its NetBird address, while dev servers usually listen on
 * localhost, so each share forwards one of these ports there. Hosts open the range on their
 * NetBird interface (fleet: traits/dev-host).
 */
const FORWARD_PORT_MIN = 47_100;
const FORWARD_PORT_MAX = 47_199;
/**
 * Marks the `netbird expose` processes T3 starts. A host-side sweep stops any whose forward port
 * no longer listens, which is what is left when T3 dies without cleaning up.
 */
const NAME_PREFIX = "t3-share";
const READY_TIMEOUT = Duration.seconds(30);
const STATUS_TIMEOUT = Duration.seconds(10);
const URL_LINE = /^\s*URL:\s*(https:\/\/\S+)\s*$/;

const NetbirdStatus = Schema.Struct({ netbirdIp: Schema.String });
const decodeNetbirdStatus = Schema.decodeUnknownOption(Schema.fromJsonString(NetbirdStatus));

interface ActiveShare {
  readonly scope: Scope.Closeable;
}

export class PublicShare extends Context.Service<
  PublicShare,
  {
    /** Shares a discovered server at a public https URL until it stops or `stop` is called. */
    readonly share: (
      input: PreviewPublicShareInput,
    ) => Effect.Effect<PreviewPublicShareResult, PreviewPublicShareError>;
    readonly stop: (input: PreviewPublicShareInput) => Effect.Effect<void>;
    /** The public URL of each shared port. */
    readonly urls: SubscriptionRef.SubscriptionRef<ReadonlyMap<number, string>>;
  }
>()("t3/preview/PublicShare") {}

export const withPublicUrls = (
  servers: ReadonlyArray<DiscoveredLocalServer>,
  urls: ReadonlyMap<number, string>,
): ReadonlyArray<DiscoveredLocalServer> =>
  urls.size === 0
    ? servers
    : servers.map((server) => {
        const publicUrl = urls.get(server.port);
        return publicUrl === undefined ? server : { ...server, publicUrl };
      });

/** `8c.lc`, `.8c.lc` and `*.8c.lc` all mean the zone. */
const normalizeDomain = (domain: string): string =>
  domain
    .trim()
    .toLowerCase()
    .replace(/^\*?\./, "");

const LABEL_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

const randomLabel = (random: SecureRandom.SecureRandom["Service"]) =>
  random
    .randomBytes(6)
    .pipe(
      Effect.map((bytes) =>
        Array.from(bytes, (byte) => LABEL_ALPHABET[byte % LABEL_ALPHABET.length]).join(""),
      ),
    );

/** Listens on the first free port in the range and pipes every connection to localhost:target. */
const openForwarder = (host: string, target: number) =>
  Effect.acquireRelease(
    Effect.callback<
      { readonly server: NodeNet.Server; readonly sockets: Set<NodeNet.Socket> },
      PreviewPublicShareError
    >((resume) => {
      const sockets = new Set<NodeNet.Socket>();
      const server = NodeNet.createServer((client) => {
        // autoSelectFamily: "localhost" may be served on ::1 only.
        const upstream = NodeNet.connect({
          host: "localhost",
          port: target,
          autoSelectFamily: true,
        });
        for (const socket of [client, upstream]) {
          sockets.add(socket);
          socket.on("close", () => sockets.delete(socket));
          socket.on("error", () => {
            client.destroy();
            upstream.destroy();
          });
        }
        client.pipe(upstream);
        upstream.pipe(client);
      });
      let port = FORWARD_PORT_MIN;
      const listen = () => server.listen({ host, port, exclusive: true });
      server.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE" && port < FORWARD_PORT_MAX) {
          port += 1;
          listen();
          return;
        }
        resume(
          Effect.fail(
            new PreviewPublicShareError({
              reason: error.code === "EADDRINUSE" ? "no-forward-port" : "unavailable",
              cause: error,
            }),
          ),
        );
      });
      server.once("listening", () => resume(Effect.succeed({ server, sockets })));
      listen();
      return Effect.sync(() => server.close());
    }),
    ({ server, sockets }) =>
      Effect.sync(() => {
        server.close();
        for (const socket of sockets) socket.destroy();
      }),
  ).pipe(
    Effect.map(({ server }) => {
      const address = server.address();
      return typeof address === "object" && address !== null ? address.port : FORWARD_PORT_MIN;
    }),
  );

const make = Effect.gen(function* () {
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const settings = yield* Settings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const active = yield* Ref.make<ReadonlyMap<number, ActiveShare>>(new Map());
  const urls = yield* SubscriptionRef.make<ReadonlyMap<number, string>>(new Map());

  const stopUnlocked = Effect.fn("PublicShare.stopUnlocked")(function* (port: number) {
    const share = (yield* Ref.get(active)).get(port);
    if (share === undefined) return;
    yield* Ref.update(active, (current) => withoutKey(current, port));
    yield* SubscriptionRef.update(urls, (current) => withoutKey(current, port));
    yield* Scope.close(share.scope, Exit.void);
  });

  const stop = Effect.fn("PublicShare.stop")(function* (input: PreviewPublicShareInput) {
    yield* lock.withPermit(stopUnlocked(input.port));
  });

  // Runs outside the share's own scope, which it closes.
  const stopLater = (port: number) => Effect.asVoid(Effect.forkIn(stop({ port }), layerScope));

  const netbirdIp = processRunner
    .run({ command: "netbird", args: ["status", "--json"], timeout: STATUS_TIMEOUT })
    .pipe(
      Effect.mapError((cause) => new PreviewPublicShareError({ reason: "unavailable", cause })),
      Effect.flatMap((output) =>
        decodeNetbirdStatus(output.stdout).pipe(
          Option.map((status) => status.netbirdIp.split("/")[0] ?? ""),
          Option.filter((ip) => NodeNet.isIPv4(ip)),
          Effect.fromOption,
          Effect.mapError(
            () =>
              new PreviewPublicShareError({
                reason: "unavailable",
                diagnostics: PreviewPublicShareError.diagnosticsOf(output.stderr),
              }),
          ),
        ),
      ),
    );

  const start = Effect.fn("PublicShare.start")(function* (
    server: DiscoveredLocalServer,
    snapshot: ReadonlyArray<DiscoveredLocalServer>,
  ) {
    const port = server.port;
    const host = yield* netbirdIp;
    const domain = normalizeDomain(
      (yield* Effect.orElseSucceed(settings.getSettings, () => null))?.publicShareDomain ?? "",
    );
    const scope = yield* Scope.fork(layerScope, "sequential");
    const started = Effect.gen(function* () {
      const forwardPort = yield* openForwarder(host, port);
      const name = domain === "" ? "" : `${yield* randomLabel(random)}.${domain}`;
      const child = yield* spawner
        .spawn(
          ChildProcess.make(
            "netbird",
            [
              "expose",
              "--with-name-prefix",
              NAME_PREFIX,
              ...(name === "" ? [] : ["--with-custom-domain", name]),
              String(forwardPort),
            ],
            { detached: false, shell: false, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
          ),
        )
        .pipe(
          Effect.mapError((cause) => new PreviewPublicShareError({ reason: "unavailable", cause })),
        );
      const output = yield* Ref.make<ReadonlyArray<string>>([]);
      const ready = yield* Deferred.make<string>();
      // Keeps draining after the URL, so later output never blocks the CLI.
      const reader = yield* child.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const url = URL_LINE.exec(line)?.[1];
          return url === undefined
            ? Ref.update(output, (lines) => [...lines, line].slice(-20))
            : Deferred.succeed(ready, url);
        }),
        Effect.ignore,
        Effect.forkScoped,
      );
      const exited = child.exitCode.pipe(
        Effect.ignore,
        Effect.andThen(Fiber.join(reader)),
        Effect.andThen(Ref.get(output)),
        Effect.flatMap((lines) =>
          Effect.fail(
            new PreviewPublicShareError({
              reason: "refused",
              diagnostics: PreviewPublicShareError.diagnosticsOf(
                lines
                  .map((line) => line.replace(/^Error:\s*(receive expose event:\s*)?/, ""))
                  .filter((line) => line.trim() !== "")
                  .join("\n"),
              ),
            }),
          ),
        ),
      );
      const url = yield* Effect.raceFirst(Deferred.await(ready), exited).pipe(
        Effect.timeoutOption(READY_TIMEOUT),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new PreviewPublicShareError({ reason: "timeout" })),
            onSome: Effect.succeed,
          }),
        ),
      );
      // The share ends with NetBird's process or the server it forwards to.
      yield* child.exitCode.pipe(Effect.ignore, Effect.andThen(stopLater(port)), Effect.forkScoped);
      yield* portDiscovery.retain;
      yield* portDiscovery.subscribe({ configuredUrls: [], initialSnapshot: snapshot }, (servers) =>
        servers.some((listed) => listed.port === port) ? Effect.void : stopLater(port),
      );
      return url;
    }).pipe(Scope.provide(scope));
    const url = yield* started.pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
    yield* Ref.update(active, (current) => new Map(current).set(port, { scope }));
    yield* SubscriptionRef.update(urls, (current) => new Map(current).set(port, url));
    return { url };
  });

  const share = Effect.fn("PublicShare.share")(function* (input: PreviewPublicShareInput) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const existing = (yield* SubscriptionRef.get(urls)).get(input.port);
        if (existing !== undefined) return { url: existing };
        const snapshot = yield* portDiscovery.scan();
        const server = snapshot.find((listed) => listed.port === input.port);
        if (server === undefined) {
          return yield* new PreviewPublicShareError({ reason: "not-found" });
        }
        return yield* start(server, snapshot);
      }),
    );
  });

  return PublicShare.of({ share, stop, urls });
});

const withoutKey = <V>(map: ReadonlyMap<number, V>, key: number): ReadonlyMap<number, V> => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

export const layer = Layer.effect(PublicShare, make);

/** Shares nothing, for tests that build the RPC layer without NetBird. */
export const layerTest = Layer.effect(
  PublicShare,
  Effect.map(SubscriptionRef.make<ReadonlyMap<number, string>>(new Map()), (urls) =>
    PublicShare.of({
      share: Effect.fn("PublicShare.share")(function* () {
        return yield* new PreviewPublicShareError({ reason: "unavailable" });
      }),
      stop: Effect.fn("PublicShare.stop")(function* () {}),
      urls,
    }),
  ),
);
