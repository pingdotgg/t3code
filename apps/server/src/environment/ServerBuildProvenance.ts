// @effect-diagnostics nodeBuiltinImport:off -- A server run from source finds its checkout beside this file.
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import {
  type BuildProvenance,
  resolveBuildProvenance,
} from "../../../../scripts/lib/build-provenance.ts";

declare const __T3CODE_BUILD_PROVENANCE__: BuildProvenance | undefined;

/** The source this server was built from: fixed into a build, read from Git once when run from source. Tests replace it. */
export class ServerBuildProvenance extends Context.Reference<Effect.Effect<BuildProvenance>>(
  "t3/environment/ServerBuildProvenance",
  {
    defaultValue: () =>
      typeof __T3CODE_BUILD_PROVENANCE__ === "undefined"
        ? Effect.runSync(
            Effect.cached(
              Effect.promise(() =>
                resolveBuildProvenance({
                  repoRoot: NodePath.resolve(import.meta.dirname, "../../../.."),
                }),
              ),
            ),
          )
        : Effect.succeed(__T3CODE_BUILD_PROVENANCE__),
  },
) {}
