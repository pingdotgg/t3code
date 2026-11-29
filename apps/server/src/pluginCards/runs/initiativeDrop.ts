import {
  PluginCardError,
  type PluginInitiativeDropInput,
  type PluginInitiativeDropResult,
  PluginRunPairState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";
import { decodeVersionedDpJson, type DpJsonRead, locateDp, runDpJson } from "./dpCommand.ts";

// The catalog version gate covers this reply because dp omits its JSON envelope.
const decodeInitiativeShow = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      initiative: Schema.Struct({ slug: Schema.String }),
      closed: Schema.Boolean,
    }),
  ),
);

const PairStatus = Schema.Struct({
  pairs: Schema.NullOr(
    Schema.Array(Schema.Struct({ initiative: Schema.String, state: PluginRunPairState })),
  ),
});

function dpReadError(read: Exclude<DpJsonRead<unknown>, { kind: "ok" }>): PluginCardError {
  switch (read.kind) {
    case "missing":
      return new PluginCardError({ reason: "dp-missing" });
    case "incompatible":
      return new PluginCardError({ reason: "dp-incompatible", detail: read.detail });
    case "failed":
      return new PluginCardError({ reason: "dp-failed", detail: read.detail });
  }
}

export const makeInitiativeDrop = Effect.gen(function* () {
  const services = (yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >()).pipe(
    Context.pick(
      FileSystem.FileSystem,
      Path.Path,
      ProcessRunner.ProcessRunner,
      HostProcess.Environment,
      HostProcess.HomeDirectory,
      HostProcess.Platform,
    ),
  );
  const claims = new Set<string>();

  const drop = Effect.fn("PluginCards.dropInitiative")(function* ({
    slug,
    reason,
  }: PluginInitiativeDropInput) {
    if (reason.length > 500 || reason.trim().length === 0) {
      return yield* new PluginCardError({ reason: "message-refused" });
    }
    const claim = Effect.suspend(() => {
      if (claims.has(slug)) return Effect.fail(new PluginCardError({ reason: "drop-in-progress" }));
      claims.add(slug);
      return Effect.void;
    });
    return yield* Effect.acquireUseRelease(
      claim,
      () =>
        Effect.gen(function* () {
          const dp = yield* locateDp;
          if (dp === null) return yield* new PluginCardError({ reason: "dp-missing" });

          const show = yield* runDpJson(dp, ["initiative", "show", slug, "--json"], (stdout) => ({
            kind: "ok",
            value: decodeInitiativeShow(stdout),
          }));
          if (show.kind === "failed" && show.code === "not_found") {
            return yield* new PluginCardError({ reason: "run-not-found" });
          }
          if (show.kind !== "ok") return yield* dpReadError(show);
          const initiative = show.value;
          if (Option.isNone(initiative) || initiative.value.initiative.slug !== slug) {
            return yield* new PluginCardError({ reason: "dp-failed" });
          }
          if (initiative.value.closed) {
            return yield* new PluginCardError({ reason: "initiative-closed" });
          }

          const close = yield* runDpJson(
            dp,
            ["initiative", "close", slug, "--dropped", reason],
            () => ({ kind: "ok", value: undefined }),
            { timeout: Duration.seconds(60) },
          );
          if (close.kind !== "ok") return yield* dpReadError(close);
          const droppedAt = DateTime.formatIso(yield* DateTime.now);

          const status = yield* runDpJson(dp, ["pair", "status", slug, "--json"], (stdout) =>
            decodeVersionedDpJson(stdout, "pair-status", PairStatus),
          );
          let pairOpen = true;
          if (status.kind === "ok") {
            const pairs = status.value.pairs ?? [];
            // A nonempty reply about another slug leaves this pair's state unknown.
            pairOpen =
              pairs.length > 0 &&
              pairs.find((pair) => pair.initiative === slug)?.state !== "closed";
          }
          return { slug, droppedAt, pairOpen } satisfies PluginInitiativeDropResult;
        }),
      () => Effect.sync(() => void claims.delete(slug)),
    );
  }, Effect.provideContext(services));

  return { drop };
});
