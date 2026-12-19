import * as NodeNet from "node:net";

import {
  PreviewPublicShareError,
  type DiscoveredLocalServer,
  type PreviewPublicShareInput,
  type PreviewPublicShareResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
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
 * NetBird names a share `<prefix>-<4 random>.<domain>`. The prefix is the easiest free letter on
 * a QWERTZ keyboard, home row first and never y or z (QWERTY swaps them), so links read
 * `a-k3x9.8c.lc`. A one-letter prefix also marks the `netbird expose` processes T3 starts: a
 * host-side sweep stops any whose forward port no longer listens, left when T3 dies first.
 */
const PREFIX_LETTERS = "asdfghjklertuiowqpnmcvbx";
// NetBird ends a share on its first failed renewal, such as a brief DNS outage.
const RESHARE_SCHEDULE = Schedule.spaced(Duration.seconds(5));
const RESHARE_ATTEMPTS = 12;
const READY_TIMEOUT = Duration.seconds(30);
const STATUS_TIMEOUT = Duration.seconds(10);
const URL_LINE = /^\s*URL:\s*(https:\/\/\S+)\s*$/;

const NetbirdStatus = Schema.Struct({ netbirdIp: Schema.String });
const decodeNetbirdStatus = Schema.decodeUnknownOption(Schema.fromJsonString(NetbirdStatus));

interface ActiveShare {
  readonly scope: Scope.Closeable;
  readonly prefix: string;
  readonly url: string;
}

const pickPrefix = (shares: Iterable<ActiveShare>): string => {
  const taken = new Set(Array.from(shares, (share) => share.prefix));
  return Array.from(PREFIX_LETTERS).find((letter) => !taken.has(letter)) ?? "a";
};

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

const NAME_ATTEMPTS = 3;

const isNameTaken = (error: PreviewPublicShareError) =>
  error.reason === "refused" && error.diagnostics?.includes("already taken") === true;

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
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const active = yield* Ref.make<ReadonlyMap<number, ActiveShare>>(new Map());
  const urls = yield* SubscriptionRef.make<ReadonlyMap<number, string>>(new Map());
  // Re-shares in progress, by the scope of the share they replace. A stop removes the entry.
  const resharing = yield* Ref.make<ReadonlyMap<number, Scope.Closeable>>(new Map());

  const stopUnlocked = Effect.fn("PublicShare.stopUnlocked")(function* (port: number) {
    yield* Ref.update(resharing, (current) => withoutKey(current, port));
    if ((yield* SubscriptionRef.get(urls)).has(port)) {
      yield* SubscriptionRef.update(urls, (current) => withoutKey(current, port));
    }
    const share = (yield* Ref.get(active)).get(port);
    if (share === undefined) return;
    yield* Ref.update(active, (current) => withoutKey(current, port));
    yield* Scope.close(share.scope, Exit.void);
  });

  const stop = Effect.fn("PublicShare.stop")(function* (input: PreviewPublicShareInput) {
    yield* lock.withPermit(stopUnlocked(input.port));
  });

  // Runs outside the share's own scope, which it closes.
  const stopLater = (port: number) => Effect.asVoid(Effect.forkIn(stop({ port }), layerScope));

  /**
   * Replaces the share whose NetBird process exited. NetBird picks a new URL. The old one stays
   * listed meanwhile, so the share still shows as public and a stop cancels the re-share.
   */
  const reshareLater = (port: number, replaced: Scope.Closeable): Effect.Effect<void> => {
    const isCurrent = Effect.map(Ref.get(resharing), (current) => current.get(port) === replaced);
    const begin = lock.withPermit(
      Effect.gen(function* () {
        if ((yield* Ref.get(active)).get(port)?.scope !== replaced) return false;
        yield* Ref.update(active, (current) => withoutKey(current, port));
        yield* Ref.update(resharing, (current) => new Map(current).set(port, replaced));
        yield* Scope.close(replaced, Exit.void);
        return true;
      }),
    );
    const attempt = lock.withPermit(
      Effect.gen(function* () {
        if (yield* isCurrent) yield* shareUnlocked(port);
      }),
    );
    const giveUp = lock.withPermit(
      Effect.gen(function* () {
        if (yield* isCurrent) yield* stopUnlocked(port);
      }),
    );
    const reshare = attempt.pipe(
      Effect.retry({
        schedule: RESHARE_SCHEDULE,
        times: RESHARE_ATTEMPTS,
        while: (error) => error.reason !== "not-found",
      }),
      Effect.catch(() => giveUp),
      Effect.andThen(
        Ref.update(resharing, (current) =>
          current.get(port) === replaced ? withoutKey(current, port) : current,
        ),
      ),
    );
    return Effect.asVoid(
      Effect.forkIn(
        Effect.flatMap(begin, (begun) => (begun ? reshare : Effect.void)),
        layerScope,
      ),
    );
  };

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
            (cause) =>
              new PreviewPublicShareError({
                reason: "unavailable",
                diagnostics: PreviewPublicShareError.diagnosticsOf(output.stderr),
                cause,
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
    const prefix = pickPrefix((yield* Ref.get(active)).values());
    const scope = yield* Scope.fork(layerScope, "sequential");
    const started = Effect.gen(function* () {
      const forwardPort = yield* openForwarder(host, port);
      const child = yield* spawner
        .spawn(
          ChildProcess.make(
            "netbird",
            [
              "expose",
              "--with-name-prefix",
              prefix,
              ...(domain === "" ? [] : ["--with-custom-domain", domain]),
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
      // Only a NetBird exit reaches this: stopping the share interrupts it first.
      yield* child.exitCode.pipe(
        Effect.ignore,
        Effect.andThen(reshareLater(port, scope)),
        Effect.forkScoped,
      );
      yield* portDiscovery.retain;
      yield* portDiscovery.subscribe({ configuredUrls: [], initialSnapshot: snapshot }, (servers) =>
        servers.some((listed) => listed.port === port) ? Effect.void : stopLater(port),
      );
      return url;
    }).pipe(Scope.provide(scope));
    const url = yield* started.pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
    yield* Ref.update(active, (current) => new Map(current).set(port, { scope, prefix, url }));
    yield* Ref.update(resharing, (current) => withoutKey(current, port));
    yield* SubscriptionRef.update(urls, (current) => new Map(current).set(port, url));
    return { url };
  });

  const shareUnlocked = Effect.fn("PublicShare.shareUnlocked")(function* (port: number) {
    const existing = (yield* Ref.get(active)).get(port);
    if (existing !== undefined) return { url: existing.url };
    const snapshot = yield* portDiscovery.scan();
    const server = snapshot.find((listed) => listed.port === port);
    if (server === undefined) {
      return yield* new PreviewPublicShareError({ reason: "not-found" });
    }
    return yield* start(server, snapshot).pipe(
      Effect.retry({ while: isNameTaken, times: NAME_ATTEMPTS - 1 }),
    );
  });

  const share = Effect.fn("PublicShare.share")(function* (input: PreviewPublicShareInput) {
    return yield* lock.withPermit(shareUnlocked(input.port));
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
