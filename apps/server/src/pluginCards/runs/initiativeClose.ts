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
import { isInitiativeSlug } from "../live/dispatchLiveSummary.ts";
import { decodeVersionedDpJson, type DpJsonRead, locateDp, runDpJson } from "./dpCommand.ts";
import { MAX_REASON } from "./pairClose.ts";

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

// `dp initiative close` neither refuses nor closes an open pair, so these are abandoned once the
// close has landed: dp's own gates (consult, design sweep) can still refuse it before that.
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

const DESIGN_SWEEP_HINT =
  "Nothing was changed. RuCode cannot pass --accept-design, so finish the design sweep or close it from a terminal.";

function closeFailure(read: Exclude<DpJsonRead<unknown>, { kind: "ok" }>): PluginCardError {
  if (read.kind !== "failed") return dpReadError(read);
  // dp appends the ledger line before it finishes, so a timeout or crash may follow a close.
  if (read.exitCode === null) {
    return new PluginCardError({ reason: "close-outcome-unknown", detail: read.detail });
  }
  switch (read.code) {
    case "consult_missing":
      return new PluginCardError({ reason: "consult-missing", detail: read.detail });
    case "design_sweep_open":
      return new PluginCardError({
        reason: "close-refused",
        detail: `${read.detail} ${DESIGN_SWEEP_HINT}`,
      });
    default:
      return new PluginCardError({ reason: "close-refused", detail: read.detail });
  }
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
      if (!isInitiativeSlug(slug)) {
        return yield* new PluginCardError({
          reason: "close-refused",
          detail: "That is not a valid initiative name.",
        });
      }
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
            let abandonPair = false;
            if (status.kind === "ok") {
              const state = (status.value.pairs ?? []).find(
                (entry) => entry.initiative === slug,
              )?.state;
              if (state !== undefined && OPEN_PAIR_STATES.has(state)) {
                abandonPair = true;
              } else if (state === "closing" || state === "closed") {
                pair = state;
              }
            } else if (!(status.kind === "failed" && status.code === "pair_not_found")) {
              return yield* dpReadError(status);
            }
            if (abandonPair && input.note.length > MAX_REASON) {
              return yield* new PluginCardError({
                reason: "close-refused",
                detail: `While a pair is running the note is also the reason the pair is abandoned, which allows ${MAX_REASON} characters at most; this note has ${input.note.length}.`,
              });
            }

            const closed = yield* runDpJson(
              dp,
              initiativeCloseArgs(input),
              () => ({ kind: "ok", value: undefined }),
              { timeout: Duration.seconds(120) },
            );
            if (closed.kind !== "ok") return yield* closeFailure(closed);
            if (abandonPair) {
              // The close has landed, so a failed abandon is reported as an open pair, not an error.
              pair = yield* options.pairClose
                .close({ slug, abandon: true, reason: input.note })
                .pipe(
                  Effect.map((result) => result.state),
                  Effect.catch((cause) =>
                    Effect.logWarning("The initiative closed but its pair could not be abandoned", {
                      slug,
                      cause,
                    }).pipe(Effect.as("open" as const)),
                  ),
                );
            }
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
