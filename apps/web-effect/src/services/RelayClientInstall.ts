import {
  RelayClientInstallProgressStageSchema,
  type RelayClientInstallProgressEvent,
} from "@t3tools/contracts/relayClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as UiAtom from "effect/ui/UiAtom";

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
