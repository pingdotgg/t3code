import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { cloneRefsCheckout, supportsRefsCloning } from "./windowsCheckoutCloner.ts";

export class CheckoutCloneError extends Schema.TaggedError<CheckoutCloneError>()(
  "CheckoutCloneError",
  {
    source: Schema.String,
    destination: Schema.String,
    errno: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not clone ${this.source} to ${this.destination}${this.errno === undefined ? "" : ` (errno ${this.errno})`}.`;
  }
}

/** Undefined on platforms where the cache cannot use copy-on-write. */
export const CheckoutCloner = Context.Reference<
  | {
      /** Whether the cache's volume can clone. Asked at the first fast checkout, not at startup. */
      readonly supported: Effect.Effect<boolean>;
      /** Clones a checkout into a new directory, sharing data blocks until either copy changes. */
      readonly clone: (
        source: string,
        destination: string,
      ) => Effect.Effect<void, CheckoutCloneError>;
    }
  | undefined
>("t3/vcs/CheckoutCloner", { defaultValue: () => undefined });

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export const layer = Layer.effect(
  CheckoutCloner,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") {
      // The volume probe passes 64-bit null pointers to GetVolumeInformationW.
      const architecture = yield* HostProcess.Architecture;
      if (architecture !== "x64" && architecture !== "arm64") return undefined;
      const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
      const release = yield* HostProcess.KernelRelease;
      const supported = Effect.tryPromise({
        try: () => supportsRefsCloning(providerStatusCacheDir, release),
        catch: (cause) =>
          new CheckoutCloneError({
            source: providerStatusCacheDir,
            destination: "GetVolumeInformationW",
            cause,
          }),
      }).pipe(Effect.orElseSucceed(() => false));
      const clone = Effect.fn("CheckoutCloner.refs")(function* (
        source: string,
        destination: string,
      ) {
        yield* Effect.tryPromise({
          try: () => cloneRefsCheckout(source, destination),
          catch: (cause) => new CheckoutCloneError({ source, destination, cause }),
        });
      });
      return { supported, clone };
    }
    if (platform !== "darwin") return undefined;
    const loadClonefile = yield* Effect.cached(
      Effect.try({
        try: () => {
          const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
          open({ library: "t3-libsystem", path: "/usr/lib/libSystem.B.dylib" });
          return (source: string, destination: string) =>
            load({
              library: "t3-libsystem",
              funcName: "clonefile",
              retType: DataType.I32,
              paramsType: [DataType.String, DataType.String, DataType.I32],
              // CLONE_NOFOLLOW: clone a symlink itself rather than its target.
              paramsValue: [source, destination, 0x0001],
              errno: true,
              // A large folder takes hundreds of milliseconds; keep it off the event loop.
              runInNewThread: true,
            });
        },
        catch: (cause) =>
          new CheckoutCloneError({ source: "ffi-rs", destination: "clonefile", cause }),
      }),
    );
    const clone = Effect.fn("CheckoutCloner.clonefile")(function* (
      source: string,
      destination: string,
    ) {
      const clonefile = yield* loadClonefile.pipe(
        Effect.mapError(
          (error) => new CheckoutCloneError({ source, destination, cause: error.cause }),
        ),
      );
      const result = yield* Effect.tryPromise({
        try: () => clonefile(source, destination),
        catch: (cause) => new CheckoutCloneError({ source, destination, cause }),
      });
      // ffi-rs types the errno form as a union with the plain return value.
      if (typeof result === "number" || result.value !== 0) {
        return yield* new CheckoutCloneError({
          source,
          destination,
          ...(typeof result === "number" ? {} : { errno: result.errnoCode }),
        });
      }
    });
    return { supported: Effect.succeed(true), clone };
  }),
);
