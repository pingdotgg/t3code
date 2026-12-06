import {
  initiativeReopenArgs,
  PluginCardError,
  type PluginInitiativeReopenInput,
  type PluginInitiativeReopenResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";
import { isInitiativeSlug } from "../live/dispatchLiveSummary.ts";
import { locateDp, runDpJson } from "../runs/dpCommand.ts";

const decodeReopenReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ type: Schema.Literal("initiative-reopen"), slug: Schema.String }),
  ),
);

type ReopenEffect = Effect.Effect<PluginInitiativeReopenResult, PluginCardError>;

export const makeInitiativeReopen = Effect.fn("DispatchRuns.makeInitiativeReopen")(function* () {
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

  const reopen = Effect.fn("PluginCards.reopenInitiative")(function* (
    input: PluginInitiativeReopenInput,
    withExpectation?: (run: ReopenEffect) => ReopenEffect,
  ) {
    const { slug } = input;
    if (!isInitiativeSlug(slug)) {
      return yield* new PluginCardError({
        reason: "reopen-refused",
        detail: "That is not a valid initiative name.",
      });
    }
    const claim = Effect.suspend(() => {
      if (claims.has(slug)) {
        return Effect.fail(new PluginCardError({ reason: "reopen-in-progress" }));
      }
      claims.add(slug);
      return Effect.void;
    });

    const run = Effect.gen(function* () {
      const dp = yield* locateDp;
      if (dp === null) return yield* new PluginCardError({ reason: "dp-missing" });
      const read = yield* runDpJson(
        dp,
        initiativeReopenArgs(input),
        (stdout) => {
          const reply = decodeReopenReply(stdout);
          return Option.isSome(reply) && reply.value.slug === slug
            ? { kind: "ok", value: { slug } }
            : { kind: "incompatible", detail: "dp did not confirm the initiative reopen." };
        },
        { timeout: Duration.seconds(60) },
      );
      if (read.kind === "ok") return read.value;
      if (read.kind === "missing") return yield* new PluginCardError({ reason: "dp-missing" });
      return yield* new PluginCardError({
        reason:
          read.kind === "failed" && read.exitCode === null
            ? "reopen-outcome-unknown"
            : "reopen-refused",
        detail: read.detail,
      });
    }).pipe(Effect.provideContext(services));

    return yield* Effect.acquireUseRelease(
      claim,
      // A duplicate must leave the running request's Board expectation alone.
      () => withExpectation?.(run) ?? run,
      () => Effect.sync(() => void claims.delete(slug)),
    );
  });

  return { reopen };
});
