import type { hostIroh } from "@t3tools/iroh";
import { formatIrohUrl } from "@t3tools/shared/irohUrl";
import { isSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as NodeNet from "node:net";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerActivation from "../serverActivation.ts";
import type { PersistedServerRuntimeState } from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Ingress from "./ingress.ts";

export type State =
  | { readonly status: "off" | "starting" }
  | { readonly status: "ready"; readonly url: string }
  | { readonly status: "failed"; readonly reason: "policy" | "settings" | "key" | "bind" };

export class IrohHost extends Context.Service<
  IrohHost,
  {
    readonly state: Effect.Effect<State>;
    readonly changes: Stream.Stream<State>;
    readonly urls: Stream.Stream<string | null>;
    readonly ownsPort: (port: number) => boolean;
  }
>()("t3/iroh/IrohHost") {}

export class HttpListener extends Context.Service<HttpListener, NodeNet.Server>()(
  "t3/iroh/IrohHost/HttpListener",
) {}

class IrohEndpointError extends Schema.TaggedError<IrohEndpointError>()("IrohEndpointError", {
  cause: Schema.Defect(),
}) {}

const bind: typeof hostIroh = async (options) => (await import("@t3tools/iroh")).hostIroh(options);

export const make = Effect.fn("IrohHost.make")(function* (
  server: NodeNet.Server,
  start: typeof hostIroh = bind,
) {
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const state = yield* SubscriptionRef.make<State>({ status: "off" });
  let ingressPort: number | undefined;
  let warned: string | undefined;
  // Neither timeout below stops the native call, and two endpoints must not share one key.
  let closing = false;
  const failed = Effect.fnUntraced(function* (
    reason: Extract<State, { status: "failed" }>["reason"],
  ) {
    // Retries repeat the same failure; one warning is enough.
    if (warned !== reason) yield* Effect.logWarning("Could not start iroh host", { reason });
    warned = reason;
    yield* SubscriptionRef.set(state, { status: "failed", reason });
  });

  const serve = Effect.fn("IrohHost.serve")(
    function* (relayUrls: ReadonlyArray<string>) {
      // A retry stays "failed" until it works, so the reason does not blink on and off.
      yield* SubscriptionRef.update(state, (current): State =>
        current.status === "failed" ? current : { status: "starting" },
      );
      const secretKey = yield* secrets
        .getOrCreateRandom("iroh-host-key", 32)
        .pipe(Effect.orElseSucceed(() => null));
      if (secretKey?.byteLength !== 32) return yield* failed("key");
      if (closing) return yield* failed("bind");
      const target = yield* Ingress.listen(server);
      ingressPort = target.port;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ingressPort = undefined;
        }),
      );
      let opening: ReturnType<typeof hostIroh> | undefined;
      // Added first: an endpoint still opening at that point closes itself once it arrives.
      yield* Effect.addFinalizer(() =>
        Effect.tryPromise({
          try: () => {
            closing = true;
            return Promise.resolve(
              opening?.then(
                (opened) => opened.close(),
                () => undefined,
              ),
            ).finally(() => {
              closing = false;
            });
          },
          catch: (cause) => new IrohEndpointError({ cause }),
        }).pipe(
          Effect.timeout("5 seconds"),
          Effect.catch(() => Effect.logWarning("Could not close iroh host")),
        ),
      );
      const host = yield* Effect.tryPromise({
        try: () => {
          opening = start({ target, secretKey, relayUrls });
          return opening;
        },
        catch: (cause) => new IrohEndpointError({ cause }),
      }).pipe(Effect.timeout("30 seconds"));
      // The native endpoint learns its relay after binding and can change it on network transitions.
      yield* Stream.tick("1 second").pipe(
        Stream.mapEffect(() =>
          Effect.try({
            try: () => formatIrohUrl(host.address()),
            catch: (cause) => new IrohEndpointError({ cause }),
          }),
        ),
        Stream.changes,
        Stream.runForEach((url) => {
          warned = undefined;
          return SubscriptionRef.set(state, { status: "ready", url });
        }),
      );
    },
    Effect.scoped,
    Effect.catch(() => failed("bind")),
  );

  const run = (relayUrls: ReadonlyArray<string>) => {
    if (!ManagedLimits.allowsRemoteClients(policy)) return failed("policy");
    // The selected relay is part of the public address, including in the CLI's runtime file.
    if (!relayUrls.every(isSecureRelayUrl)) return failed("settings");
    // The network may not be up yet at boot, and a working endpoint can stop.
    return serve(relayUrls).pipe(Effect.andThen(Effect.sleep("30 seconds")), Effect.forever);
  };

  yield* ServerActivation.forkParked(
    Effect.gen(function* () {
      const changes = yield* settings.subscribeChanges;
      // A settings file that stops being readable sends no change, so it is also checked on a timer.
      yield* Stream.concat(
        Stream.succeed(undefined),
        Stream.merge(Stream.as(changes, undefined), Stream.tick("5 seconds")),
      ).pipe(
        Stream.mapEffect(() => settings.getSettings.pipe(Effect.orElseSucceed(() => null))),
        Stream.map((value) => {
          if (value === null) return null;
          return value.irohEnabled ? value.irohRelayUrls : false;
        }),
        // Every settings write decodes a new array, and a restart drops everyone connected.
        Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
        Stream.switchMap((relays) =>
          Stream.fromEffectDrain(
            relays === null
              ? failed("settings")
              : relays === false
                ? SubscriptionRef.set(state, { status: "off" })
                : run(relays),
          ),
        ),
        Stream.runDrain,
      );
    }).pipe(Effect.scoped),
  );
  const changes = SubscriptionRef.changes(state);
  return IrohHost.of({
    state: SubscriptionRef.get(state),
    changes,
    urls: changes.pipe(
      Stream.map((value) => (value.status === "ready" ? value.url : null)),
      Stream.changes,
    ),
    ownsPort: (port) => {
      const bound = server.address();
      return port === ingressPort || (typeof bound === "object" && bound?.port === port);
    },
  });
});

export const layer = Layer.effect(
  IrohHost,
  Effect.flatMap(HttpListener, (server) => make(server)),
);

export const runtimeStates = (
  state: PersistedServerRuntimeState,
  tunnels: Stream.Stream<NonNullable<PersistedServerRuntimeState["connectTunnel"]> | null>,
  urls: Stream.Stream<string | null>,
) =>
  Stream.zipLatestWith(tunnels, urls, (connectTunnel, irohUrl) => ({
    ...state,
    ...(connectTunnel ? { connectTunnel } : undefined),
    ...(irohUrl ? { irohUrl } : undefined),
  }));
