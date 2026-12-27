import type {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  ServerNpmRelease,
} from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

/** CabriCode is not on npm, and npm's `t3` is T3 Code, so every release reads as unpublished. */
export const layer = Layer.succeed(NpmRelease, {
  get: Effect.fn("NpmRelease.get")(() => Effect.succeed(null)),
});
