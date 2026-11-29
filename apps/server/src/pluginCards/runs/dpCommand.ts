import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";

/**
 * The first dp release whose pair, tab and catalog JSON this server reads.
 * @public
 */
export const DP_MIN_VERSION = "0.81.0";

/** The server's PATH first, then `~/.local/bin/dp`, where dp's installer puts it. */
export const locateDp = Effect.gen(function* () {
  const onPath = yield* resolveCommandPath("dp");
  if (onPath !== null) return onPath;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  return yield* resolveCommandPath(path.join(home, ".local", "bin", "dp"));
}).pipe(Effect.withSpan("DispatchRuns.locateDp"));

const versionParts = (version: string) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match === null ? [0, 0, 0] : [Number(match[1]), Number(match[2]), Number(match[3])];
};

/** Orders by major, minor and patch; a pre-release or build suffix is ignored. */
export function compareDpVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index++) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export type DpJsonRead<A> =
  | { readonly kind: "ok"; readonly value: A }
  | { readonly kind: "missing" }
  | { readonly kind: "incompatible"; readonly detail: string }
  | {
      readonly kind: "failed";
      readonly detail: string;
      readonly code: string | null;
      readonly exitCode: number | null;
    };

/** The last `ERROR_CODE=` line dp printed. */
export function dpErrorCode(stderr: string): string | null {
  let code: string | null = null;
  for (const line of stderr.split("\n")) {
    const match = /^ERROR_CODE=(\S+)$/.exec(line.trim());
    if (match?.[1] !== undefined) code = match[1];
  }
  return code;
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * Decodes a dp reply that carries `{"v":1,"type":...}`. Any other envelope is a dp this server
 * does not understand, so it is reported as incompatible instead of being half-read.
 */
export function decodeVersionedDpJson<S extends Schema.ConstraintDecoder<unknown>>(
  stdout: string,
  type: string,
  schema: S,
): DpJsonRead<S["Type"]> {
  const parsed = decodeJson(stdout);
  if (Option.isNone(parsed) || typeof parsed.value !== "object" || parsed.value === null) {
    return { kind: "incompatible", detail: `dp did not print a JSON object for ${type}.` };
  }
  const envelope = parsed.value as { readonly v?: unknown; readonly type?: unknown };
  if (envelope.type !== type || envelope.v !== 1) {
    return {
      kind: "incompatible",
      detail: `dp printed ${String(envelope.type)} v${String(envelope.v)}; expected ${type} v1.`,
    };
  }
  const decoded = Schema.decodeOption(schema)(parsed.value);
  return Option.isSome(decoded)
    ? { kind: "ok", value: decoded.value }
    : { kind: "incompatible", detail: `dp printed a ${type} this server cannot read.` };
}

const failureDetail = (stderr: string, exitCode: number | null) =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("ERROR_CODE=")) ??
  (exitCode === null ? "dp did not exit." : `dp exited with code ${exitCode}.`);

export const runDpJson = Effect.fn("DispatchRuns.runDpJson")(function* <A>(
  dp: string,
  args: ReadonlyArray<string>,
  decode: (stdout: string) => DpJsonRead<A>,
  options: { readonly cwd?: string; readonly timeout?: Duration.Input } = {},
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const output = yield* runner
    .run({
      command: dp,
      args,
      cwd: options.cwd ?? (yield* HostProcess.HomeDirectory),
      timeout: options.timeout ?? Duration.seconds(15),
      // dp resolves DISPATCH_INITIATIVES_ROOT itself, so it must see the environment the server read.
      env: yield* HostProcess.Environment,
    })
    .pipe(Effect.result);
  if (Result.isFailure(output)) {
    return {
      kind: "failed",
      detail: output.failure.message,
      code: null,
      exitCode: null,
    } satisfies DpJsonRead<A> as DpJsonRead<A>;
  }
  const { code, stderr, stdout } = output.success;
  if (code !== 0) {
    return {
      kind: "failed",
      detail: failureDetail(stderr, code),
      code: dpErrorCode(stderr),
      exitCode: code,
    } satisfies DpJsonRead<A> as DpJsonRead<A>;
  }
  return decode(stdout);
});
