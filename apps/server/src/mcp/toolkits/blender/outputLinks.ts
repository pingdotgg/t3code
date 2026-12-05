import type { BlenderJobOutput, BlenderJobRef } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AssetAccess from "../../../assets/AssetAccess.ts";
import * as Blender from "../../../blender/Blender.ts";

/** Signed asset URLs for a job's outputs, as clients get them; relative to the server's origin. */
export class BlenderOutputLinks extends Context.Service<
  BlenderOutputLinks,
  {
    readonly mint: (
      ref: BlenderJobRef & { readonly output: BlenderJobOutput; readonly revision?: number },
    ) => Effect.Effect<string | null>;
  }
>()("t3/mcp/toolkits/blender/outputLinks/BlenderOutputLinks") {}

export const layer = Layer.effect(
  BlenderOutputLinks,
  Effect.gen(function* () {
    const blender = yield* Blender.Blender;
    const assets =
      yield* Effect.context<Effect.Services<ReturnType<typeof AssetAccess.issueAssetUrl>>>();
    return BlenderOutputLinks.of({
      mint: Effect.fn("BlenderOutputLinks.mint")(function* (ref) {
        return yield* blender.outputFile(ref).pipe(
          Effect.flatMap((outputPath) =>
            AssetAccess.issueAssetUrl({ resource: { _tag: "blender-output", ...ref }, outputPath }),
          ),
          Effect.map((issued) => issued.relativeUrl),
          Effect.provideContext(assets),
          Effect.orElseSucceed(() => null),
        );
      }),
    });
  }),
);
