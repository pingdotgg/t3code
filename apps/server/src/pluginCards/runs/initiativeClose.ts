import {
  CONSULT_SKIP_MIN_WORDS,
  consultSkipReasonIsValid,
  initiativeCloseArgs,
  PluginCardError,
  type PluginInitiativeCloseInput,
  type PluginInitiativeCloseResult,
  type PluginPairCloseInput,
  type PluginPairCloseResult,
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
import { resolveInitiativeCheckout } from "../dispatch/initiativeCheckout.ts";
import { dispatchInitiativesRoot, listLiveInitiatives } from "../dispatch/liveRegistry.ts";
import { decodeVersionedDpJson, type DpJsonRead, locateDp, runDpJson } from "./dpCommand.ts";

type PairCloseService = {
  readonly close: (
    input: PluginPairCloseInput,
  ) => Effect.Effect<PluginPairCloseResult, PluginCardError>;
};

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

// `dp initiative close` neither refuses nor closes an open pair, so these are abandoned first.
const OPEN_PAIR_STATES: ReadonlySet<PluginRunPairState> = new Set([
  "running",
  "degraded",
  "maintenance",
]);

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

function closeFailure(read: Exclude<DpJsonRead<unknown>, { kind: "ok" }>): PluginCardError {
  if (read.kind !== "failed" || read.exitCode === null) return dpReadError(read);
  return new PluginCardError({
    reason: read.code === "consult_missing" ? "consult-missing" : "close-refused",
    detail: read.detail,
  });
}

export const makeInitiativeClose = Effect.fn("DispatchRuns.makeInitiativeClose")(
  function* (options: { readonly pairClose: PairCloseService }) {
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

    const close = Effect.fn("PluginCards.closeInitiative")(function* (
      input: PluginInitiativeCloseInput,
    ) {
      const { slug } = input;
      if (
        input.consultSkipReason !== undefined &&
        !consultSkipReasonIsValid(input.consultSkipReason)
      ) {
        return yield* new PluginCardError({
          reason: "close-refused",
          detail: `A review-skip reason needs at least ${CONSULT_SKIP_MIN_WORDS} words.`,
        });
      }
      const claim = Effect.suspend(() => {
        if (claims.has(slug))
          return Effect.fail(new PluginCardError({ reason: "close-in-progress" }));
        claims.add(slug);
        return Effect.void;
      });
      return yield* Effect.acquireUseRelease(
        claim,
        () =>
          Effect.gen(function* () {
            // Before any dp call: the person confirmed a command naming this checkout, so a
            // different one must not run even for a read.
            const root = yield* dispatchInitiativesRoot;
            const liveEntry =
              (yield* listLiveInitiatives(root)).find((entry) => entry.slug === slug) ?? null;
            const checkout = yield* resolveInitiativeCheckout(root, slug, liveEntry);
            if (checkout !== input.dir) {
              return yield* new PluginCardError({ reason: "close-target-changed" });
            }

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
            // dp itself accepts a second close and appends another closure.
            if (initiative.value.closed) {
              return yield* new PluginCardError({ reason: "initiative-closed" });
            }

            const status = yield* runDpJson(dp, ["pair", "status", slug, "--json"], (stdout) =>
              decodeVersionedDpJson(stdout, "pair-status", PairStatus),
            );
            let pair: PluginInitiativeCloseResult["pair"] = "none";
            if (status.kind === "ok") {
              const state = (status.value.pairs ?? []).find(
                (entry) => entry.initiative === slug,
              )?.state;
              if (state !== undefined && OPEN_PAIR_STATES.has(state)) {
                pair = (yield* options.pairClose.close({ slug, abandon: true, reason: input.note }))
                  .state;
              } else if (state === "closing" || state === "closed") {
                pair = state;
              }
            } else if (!(status.kind === "failed" && status.code === "pair_not_found")) {
              return yield* dpReadError(status);
            }

            const closed = yield* runDpJson(
              dp,
              initiativeCloseArgs(input),
              () => ({ kind: "ok", value: undefined }),
              { timeout: Duration.seconds(120) },
            );
            if (closed.kind !== "ok") return yield* closeFailure(closed);
            const closedAt = DateTime.formatIso(yield* DateTime.now);
            return {
              slug,
              outcome: input.outcome,
              closedAt,
              pair,
            } satisfies PluginInitiativeCloseResult;
          }),
        () => Effect.sync(() => void claims.delete(slug)),
      );
    }, Effect.provideContext(services));

    return { close };
  },
);
