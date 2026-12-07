// @effect-diagnostics nodeBuiltinImport:off - the host-wide queue runs from the server user's home.
import type { ReviewdeskQueueRow } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";

import { ProcessRunner } from "../../../processRunner.ts";

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

const IsoDateTime = Schema.String.check(
  Schema.isPattern(
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/,
  ),
  Schema.makeFilter((value) => {
    if (Option.isNone(DateTime.make(value))) return false;
    const date = value.slice(0, 10);
    const parsed = DateTime.make(date);
    return Option.isSome(parsed) && DateTime.formatIsoDateUtc(parsed.value) === date;
  }),
);

const HttpUrl = Schema.String.check(
  Schema.makeFilter((value) => {
    const protocol = URL.parse(value)?.protocol;
    return protocol === "http:" || protocol === "https:";
  }),
);

const QueueMineRow = Schema.Struct({
  projectId: Schema.Number,
  iid: Schema.Number,
  ref: NonEmptyString,
  title: Schema.String,
  url: HttpUrl,
  role: Schema.Literals(["author", "reviewer"]),
  section: Schema.String,
  turn: Schema.NullOr(
    Schema.Struct({
      who: Schema.Literals(["you", "them"]),
      name: Schema.String,
      username: NonEmptyString,
    }),
  ),
  why: Schema.NullOr(
    Schema.Struct({
      kind: Schema.String,
      text: NonEmptyString,
      at: Schema.NullOr(IsoDateTime),
      count: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      people: Schema.Array(Schema.Struct({ name: Schema.String, username: Schema.String })).check(
        Schema.isMaxLength(5),
      ),
    }),
  ),
  ballSince: IsoDateTime,
});

const decodeQueueMine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ schemaVersion: Schema.Literal(1), rows: Schema.Array(QueueMineRow) }),
  ),
);

export type QueueMineRead =
  | {
      readonly _tag: "ok";
      readonly rows: ReadonlyArray<ReviewdeskQueueRow>;
      readonly readAt: string;
    }
  | { readonly _tag: "absent"; readonly reason: "missing" | "not-paired" | "unsupported" }
  | { readonly _tag: "failed"; readonly readAt: string };

const PROGRAM = "reviewdesk";
const reported = new Set<"missing" | "unsupported">();

const warn = (
  outcome: "missing" | "unsupported" | "timed-out" | "failed",
  exitCode: number | null,
) => Effect.logWarning({ program: PROGRAM, outcome, exitCode });

const warnOnce = Effect.fnUntraced(function* (
  outcome: "missing" | "unsupported",
  exitCode: number | null,
) {
  if (reported.has(outcome)) return;
  reported.add(outcome);
  yield* warn(outcome, exitCode);
});

const read = Effect.fn("PluginCards.reviewdesk.readQueueMine")(function* (): Effect.fn.Return<
  QueueMineRead,
  never,
  ProcessRunner
> {
  const runner = yield* ProcessRunner;
  const result = yield* runner
    .run({
      command: PROGRAM,
      args: ["queue", "--mine", "--json"],
      cwd: NodeOS.homedir(),
      timeout: "15 seconds",
      maxOutputBytes: 256 * 1024,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(Effect.result);

  const readAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  if (result._tag === "Failure") {
    if (result.failure._tag === "ProcessSpawnError") {
      yield* warnOnce("missing", null);
      return { _tag: "absent", reason: "missing" };
    }
    yield* warn(result.failure._tag === "ProcessTimeoutError" ? "timed-out" : "failed", null);
    return { _tag: "failed", readAt };
  }

  const { code, timedOut, stdout, stdoutTruncated, stdoutInvalidUtf8 } = result.success;
  if (timedOut || code === null) {
    yield* warn(timedOut ? "timed-out" : "failed", code);
    return { _tag: "failed", readAt };
  }
  if (code === 3) return { _tag: "absent", reason: "not-paired" };
  if (code !== 0) {
    yield* warn("failed", code);
    return { _tag: "failed", readAt };
  }

  const decoded = stdoutTruncated || stdoutInvalidUtf8 ? Option.none() : decodeQueueMine(stdout);
  if (Option.isNone(decoded)) {
    yield* warnOnce("unsupported", code);
    return { _tag: "absent", reason: "unsupported" };
  }

  const rows = decoded.value.rows.map(({ ref, title, url, role, turn, why, ballSince }) => ({
    ref,
    title,
    url,
    role,
    turn: turn === null ? null : { who: turn.who, name: turn.name },
    why: why === null ? null : { text: why.text, at: why.at },
    ballSince,
  }));
  return { _tag: "ok", rows, readAt };
});

export const readQueueMine = read();
