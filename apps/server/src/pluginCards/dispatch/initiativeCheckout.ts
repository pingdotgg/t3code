import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { DispatchLiveInitiative } from "./liveRegistry.ts";

const decodePairDir = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ dir: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
);

const nonEmpty = (value: string | null | undefined) =>
  value === undefined || value === null || value === "" ? null : value;

/**
 * The checkout `dp initiative close --dir` reads its consult check from: the live entry's
 * orchestrator directory, else its first repo root, else the pair record's `dir`.
 */
export const resolveInitiativeCheckout = Effect.fn("DispatchReader.resolveInitiativeCheckout")(
  function* (root: string, slug: string, live: DispatchLiveInitiative | null) {
    const fromLive = nonEmpty(live?.orchestratorCwd) ?? nonEmpty(live?.repos?.[0]?.root);
    if (fromLive !== null) return fromLive;
    // The close flow passes a client-supplied slug, which must not leave `.pairs`.
    if (slug === "" || slug.startsWith(".") || /[/\\]/.test(slug)) return null;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const record = yield* fs
      .readFileString(path.join(root, ".pairs", slug, "record.json"))
      .pipe(Effect.map(decodePairDir), Effect.orElseSucceed(Option.none));
    return Option.isSome(record) ? nonEmpty(record.value.dir) : null;
  },
);
