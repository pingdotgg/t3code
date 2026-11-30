import {
  PluginCardError,
  type PluginPairCloseInput,
  type PluginPairCloseResult,
  PluginRunPairState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";
import {
  compareDpVersions,
  decodeVersionedDpJson,
  locateDp,
  runDpJson,
  type DpJsonRead,
} from "./dpCommand.ts";
import type { RunsReadinessView } from "./runsSource.ts";
import { tabSendArgs } from "./tabSend.ts";

/** The first dp that accepts `pair close --operator`, so a person can close from RuCode. */
const PAIR_CLOSE_MIN_VERSION = "0.83.0";
const OPERATOR = "rucode";
const MAX_REASON = 500;

const PairCloseReply = Schema.Struct({
  record: Schema.Struct({
    state: PluginRunPairState,
    roles: Schema.Struct({
      supervisor: Schema.Struct({ session_id: Schema.String, incarnation: Schema.Number }),
    }),
  }),
  next: Schema.NullOr(Schema.Array(Schema.String)),
});

/** The confirmation is dp's canonical action string; the dialog the person confirmed names it. */
function pairCloseArgs(input: {
  readonly slug: string;
  readonly abandon: boolean;
  readonly reason: string | null;
}): ReadonlyArray<string> {
  const action = input.abandon ? "close --abandon" : "close";
  return [
    "pair",
    "close",
    input.slug,
    ...(input.abandon ? ["--abandon"] : []),
    ...(input.reason === null ? [] : [`--reason=${input.reason}`]),
    `--operator=${OPERATOR}`,
    `--confirm=pair ${action} ${input.slug}`,
    "--json",
  ];
}

const stripDpPrefix = (detail: string) => detail.replace(/^dp:\s*/, "");

function closeFailure(read: Exclude<DpJsonRead<unknown>, { kind: "ok" }>): PluginCardError {
  switch (read.kind) {
    case "missing":
      return new PluginCardError({ reason: "dp-missing" });
    case "incompatible":
      return new PluginCardError({ reason: "dp-incompatible", detail: read.detail });
    case "failed": {
      const detail = stripDpPrefix(read.detail);
      if (read.exitCode === null) return new PluginCardError({ reason: "dp-failed", detail });
      switch (read.code) {
        case "pair_incomplete":
          return new PluginCardError({ reason: "pair-incomplete", detail });
        case "pair_not_found":
          return new PluginCardError({ reason: "run-not-found" });
        default:
          return new PluginCardError({ reason: "pair-close-refused", detail });
      }
    }
  }
}

export const makePairClose = Effect.fn("DispatchRuns.makePairClose")(function* (options: {
  readonly readiness: RunsReadinessView;
}) {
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

  const close = Effect.fn("PluginCards.closePair")(function* ({
    slug,
    abandon,
    reason,
  }: PluginPairCloseInput) {
    const text = reason?.trim() ?? "";
    if (text.length > MAX_REASON || (abandon && text === "")) {
      return yield* new PluginCardError({ reason: "message-refused" });
    }
    const { dp: tool } = yield* options.readiness.current;
    if (tool.version === null || compareDpVersions(tool.version, PAIR_CLOSE_MIN_VERSION) < 0) {
      return yield* new PluginCardError({
        reason: "dp-incompatible",
        detail: `Closing a pair from RuCode needs dispatch ${PAIR_CLOSE_MIN_VERSION} or later.`,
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
          const dp = yield* locateDp;
          if (dp === null) return yield* new PluginCardError({ reason: "dp-missing" });
          const read = yield* runDpJson(
            dp,
            pairCloseArgs({ slug, abandon, reason: text === "" ? null : text }),
            (stdout) => decodeVersionedDpJson(stdout, "pair-close", PairCloseReply),
            // dp waits up to a minute for pending consults before it closes.
            { timeout: Duration.seconds(90) },
          );
          if (read.kind !== "ok") return yield* closeFailure(read);
          const { record, next } = read.value;
          const state = record.state === "closed" ? "closed" : "closing";
          const instruction = next?.[0];
          const supervisor = record.roles.supervisor;
          // An idle supervisor never takes the turn that confirms its cleanup, so the close
          // would wait forever; dp hands the closer the instruction to relay.
          if (state === "closing" && instruction !== undefined && supervisor.session_id !== "") {
            const sent = yield* runDpJson(
              dp,
              tabSendArgs({
                sessionId: supervisor.session_id,
                text: instruction,
                key: `pair-close:${slug}:${supervisor.incarnation}`,
              }),
              () => ({ kind: "ok", value: undefined }),
              { timeout: Duration.seconds(30) },
            );
            if (sent.kind !== "ok") {
              yield* Effect.logWarning("Couldn't pass the close cleanup to the supervisor", {
                slug,
                detail: sent.kind === "failed" ? sent.detail : sent.kind,
              });
            }
          }
          return { slug, state } satisfies PluginPairCloseResult;
        }),
      () => Effect.sync(() => void claims.delete(slug)),
    );
  }, Effect.provideContext(services));

  return { close };
});
