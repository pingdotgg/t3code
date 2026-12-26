import {
  RelayClientInstallProgressStageSchema,
  type RelayClientInstallProgressEvent,
} from "@t3tools/contracts/relayClient";
import { CloudEnvironmentLinkError } from "@t3tools/client-runtime/cloud-link";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { request, runStream } from "@t3tools/client-runtime/rpc";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as UiAtom from "effect/ui/UiAtom";
import { msg } from "gt-i18n";

// apps/web/src/cloud/relayClientInstallDialog.ts: linking asks the user before the host downloads
// the relay client, then shows its progress. The dialog reads `InstallState`; linking calls
// `confirm`, and the dialog answers through `respond`.

export const RelayClientInstallView = Schema.Union([
  Schema.Struct({ status: Schema.Literal("idle") }),
  Schema.Struct({ status: Schema.Literal("confirming"), version: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("installing"),
    version: Schema.String,
    stage: RelayClientInstallProgressStageSchema,
  }),
]);
export type RelayClientInstallView = typeof RelayClientInstallView.Type;

const IDLE: RelayClientInstallView = { status: "idle" };

/** The install's state: linking (outside the tree) writes it, the dialog reads it. */
export const InstallState = UiAtom.share(
  Atom.make<RelayClientInstallView>(IDLE).pipe(Atom.keepAlive),
  { name: "RelayClientInstall", schema: RelayClientInstallView },
);

export class RelayClientInstallBusyError extends Schema.TaggedError<RelayClientInstallBusyError>()(
  "RelayClientInstallBusyError",
  { requestedVersion: Schema.String, activeVersion: Schema.String },
) {
  override get message(): string {
    return `Cannot confirm relay client installation ${this.requestedVersion}; installation ${this.activeVersion} is in progress.`;
  }
}

export class RelayClientInstall extends Context.Service<
  RelayClientInstall,
  {
    /** Asks to install `version`; true once the user agrees. */
    readonly confirm: (version: string) => Effect.Effect<boolean, RelayClientInstallBusyError>;
    readonly respond: (confirmed: boolean) => Effect.Effect<void>;
    readonly progress: (event: RelayClientInstallProgressEvent) => Effect.Effect<void>;
    readonly finish: Effect.Effect<void>;
  }
>()("@t3tools/web-effect/services/RelayClientInstall") {}

const make = Effect.gen(function* () {
  const registry = yield* AtomRegistry.AtomRegistry;
  const get = Effect.sync(() => registry.get(InstallState.atom));
  const set = (view: RelayClientInstallView) =>
    Effect.sync(() => registry.set(InstallState.atom, view));
  const pending = yield* Ref.make(Option.none<Deferred.Deferred<boolean>>());

  const settle = (confirmed: boolean) =>
    Ref.getAndSet(pending, Option.none()).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (deferred) => Deferred.succeed(deferred, confirmed),
        }),
      ),
    );

  const confirm = Effect.fn("RelayClientInstall.confirm")(function* (version: string) {
    const current = yield* get;
    if (current.status !== "idle") {
      return yield* new RelayClientInstallBusyError({
        requestedVersion: version,
        activeVersion: current.version,
      });
    }
    const deferred = yield* Deferred.make<boolean>();
    yield* Ref.set(pending, Option.some(deferred));
    yield* set({ status: "confirming", version });
    return yield* Deferred.await(deferred);
  });

  const respond = Effect.fn("RelayClientInstall.respond")(function* (confirmed: boolean) {
    const current = yield* get;
    if (current.status !== "confirming") return;
    yield* set(
      confirmed ? { status: "installing", version: current.version, stage: "checking" } : IDLE,
    );
    yield* settle(confirmed);
  });

  const progress = Effect.fn("RelayClientInstall.progress")(function* (
    event: RelayClientInstallProgressEvent,
  ) {
    if (event.type !== "progress") return;
    const current = yield* get;
    if (current.status === "installing") yield* set({ ...current, stage: event.stage });
  });

  return RelayClientInstall.of({
    confirm,
    respond,
    progress,
    finish: settle(false).pipe(Effect.andThen(set(IDLE))),
  });
});

/** Writes `InstallState` in the app's registry, which the dialog reads. */
export const layer = Layer.effect(RelayClientInstall, make);

/**
 * apps/web's ensureRelayClientAvailable, client-runtime's `prepareTunnel` here: installs the relay
 * client on an environment that has none, once the user agrees.
 */
export const ensureRelayClientAvailable = Effect.fn("RelayClientInstall.ensureAvailable")(
  function* (environmentId: EnvironmentId) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const install = yield* RelayClientInstall;
    const failWith = (text: string) => (cause: unknown) =>
      CloudEnvironmentLinkError.of([text], { cause });
    const status = yield* registry
      .run(environmentId, request(WS_METHODS.cloudGetRelayClientStatus, {}))
      .pipe(Effect.mapError(failWith(msg("Could not check relay client availability."))));
    if (status.status === "available") return;
    if (status.status === "unsupported") {
      return yield* CloudEnvironmentLinkError.of([
        msg`T3 Code cannot install the relay client automatically on ${{ platform: status.platform }}-${{ arch: status.arch }}.`,
      ]);
    }
    const confirmed = yield* install
      .confirm(status.version)
      .pipe(Effect.mapError(failWith(msg("Could not confirm relay client installation."))));
    if (!confirmed) {
      return yield* CloudEnvironmentLinkError.of([msg("Relay client installation was cancelled.")]);
    }
    const installed = yield* registry
      .runStream(
        environmentId,
        runStream(WS_METHODS.cloudInstallRelayClient, {}).pipe(
          Stream.tap((event) => install.progress(event)),
        ),
      )
      .pipe(
        Stream.runLast,
        Effect.mapError(failWith(msg("Could not install the relay client."))),
        Effect.ensuring(install.finish),
      );
    if (Option.isNone(installed) || installed.value.type !== "complete") {
      return yield* CloudEnvironmentLinkError.of([
        msg("The relay client install completed without a final status."),
      ]);
    }
    const installedStatus = installed.value.status;
    if (installedStatus.status !== "available") {
      return yield* CloudEnvironmentLinkError.of([
        installedStatus.status === "unsupported"
          ? msg`T3 Code cannot install the relay client automatically on ${{ platform: installedStatus.platform }}-${{ arch: installedStatus.arch }}.`
          : msg("The relay client is still unavailable after installation."),
      ]);
    }
  },
);
