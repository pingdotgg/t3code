import {
  type ServerSetSpotlightExclusionInput,
  SpotlightExclusionError,
  type SpotlightExclusionStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

const OSASCRIPT_BIN = "/usr/bin/osascript";
const SPOTLIGHT_TIMEOUT = "10 seconds";

// Calls the private CoreServices functions System Settings uses for Spotlight Search Privacy.
// Resolves them via dlopen/dlsym so a macOS release without them reports `unavailable` cleanly.
const SPOTLIGHT_PRIVACY_SCRIPT = `
ObjC.import("CoreServices");
ObjC.import("Foundation");
ObjC.bindFunction("dlopen", ["unsigned long", ["char *", "int"]]);
ObjC.bindFunction("dlsym", ["unsigned long", ["unsigned long", "char *"]]);

const RTLD_NOW = 2;
const FRAMEWORK = "/System/Library/Frameworks/CoreServices.framework/CoreServices";

function isNonNullPointer(value) {
  return value !== null && value !== undefined && String(value) !== "0";
}

function hasSymbols() {
  const handle = $.dlopen(FRAMEWORK, RTLD_NOW);
  if (!isNonNullPointer(handle)) return false;
  return (
    isNonNullPointer($.dlsym(handle, "_MDCopyExclusionList")) &&
    isNonNullPointer($.dlsym(handle, "_MDSetExclusion"))
  );
}

function readExclusions() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const raw = $._MDCopyExclusionList();
    if (raw && !raw.isNil()) {
      const list = ObjC.deepUnwrap(raw);
      if (Array.isArray(list) && list.every((item) => typeof item === "string")) {
        return list;
      }
      return null;
    }
    if (attempt < 3) $.NSThread.sleepForTimeInterval(0.1 * attempt);
  }
  return null;
}

function run(argv) {
  if (!hasSymbols()) {
    return JSON.stringify({ ok: false, code: "unavailable" });
  }
  ObjC.bindFunction("_MDCopyExclusionList", ["id", []]);
  ObjC.bindFunction("_MDSetExclusion", ["int", ["id", "unsigned char"]]);
  const mode = argv[0] || "list";
  if (mode === "list") {
    const exclusions = readExclusions();
    if (!exclusions) return JSON.stringify({ ok: false, code: "read-failed" });
    return JSON.stringify({ ok: true, exclusions });
  }
  if (mode === "set") {
    const target = argv[1];
    const excluded = argv[2] === "1" ? 1 : 0;
    const before = readExclusions();
    if (!before) return JSON.stringify({ ok: false, code: "read-failed" });
    const status = $._MDSetExclusion($(target), excluded);
    if (status !== 0) return JSON.stringify({ ok: false, code: "set-failed", status });
    const after = readExclusions();
    if (!after) return JSON.stringify({ ok: false, code: "read-failed" });
    return JSON.stringify({ ok: true, before, after });
  }
  return JSON.stringify({ ok: false, code: "read-failed" });
}
`;

const JxaListResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    exclusions: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals(["unavailable", "read-failed"]),
  }),
]);

const JxaSetResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    before: Schema.Array(Schema.String),
    after: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals(["unavailable", "read-failed", "set-failed"]),
    status: Schema.optional(Schema.Int),
  }),
]);

const decodeJxaListResult = Schema.decodeUnknownEffect(Schema.fromJsonString(JxaListResult));
const decodeJxaSetResult = Schema.decodeUnknownEffect(Schema.fromJsonString(JxaSetResult));

function normalizePosixPath(value: string): string {
  if (value.length <= 1) return value;
  const trimmed = value.replace(/\/+$/, "");
  return trimmed.length === 0 ? "/" : trimmed;
}

function findParentExclusion(
  targetDirectory: string,
  normalizedExclusions: ReadonlyArray<string>,
): string | null {
  let deepest: string | null = null;
  for (const candidate of normalizedExclusions) {
    if (candidate === targetDirectory) continue;
    const coversTarget =
      (candidate === "/" && targetDirectory !== "/") || targetDirectory.startsWith(`${candidate}/`);
    if (coversTarget && (deepest === null || candidate.length > deepest.length)) {
      deepest = candidate;
    }
  }
  return deepest;
}

function buildStatus(
  directory: string,
  exclusions: ReadonlyArray<string>,
): SpotlightExclusionStatus {
  const normalizedDir = normalizePosixPath(directory);
  const normalizedExclusions = exclusions.map(normalizePosixPath);
  return {
    available: true,
    directory: normalizedDir,
    excluded: normalizedExclusions.includes(normalizedDir),
    excludedByParent: findParentExclusion(normalizedDir, normalizedExclusions),
  };
}

export class SpotlightExclusion extends Context.Service<
  SpotlightExclusion,
  {
    readonly getStatus: Effect.Effect<SpotlightExclusionStatus, SpotlightExclusionError>;
    readonly setExcluded: (
      input: ServerSetSpotlightExclusionInput,
    ) => Effect.Effect<SpotlightExclusionStatus, SpotlightExclusionError>;
  }
>()("t3/environment/SpotlightExclusion") {}

const make = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostPlatform = yield* HostProcess.Platform;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const writePermit = yield* Semaphore.make(1);

  const runScript = Effect.fn("SpotlightExclusion.runScript")(function* (
    args: ReadonlyArray<string>,
    failureReason: "read_failed" | "write_failed",
  ) {
    const result = yield* processRunner
      .run({
        command: OSASCRIPT_BIN,
        args: ["-l", "JavaScript", "-e", SPOTLIGHT_PRIVACY_SCRIPT, "--", ...args],
        timeout: SPOTLIGHT_TIMEOUT,
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.mapError((cause) => new SpotlightExclusionError({ reason: failureReason, cause })),
      );
    if (result.timedOut || result.code !== 0) {
      return yield* new SpotlightExclusionError({
        reason: failureReason,
        ...(result.code === null ? {} : { status: Number(result.code) }),
      });
    }
    return result.stdout.trim();
  });

  const listExclusions = Effect.fn("SpotlightExclusion.listExclusions")(function* () {
    const stdout = yield* runScript(["list"], "read_failed");
    return yield* decodeJxaListResult(stdout).pipe(
      Effect.mapError((cause) => new SpotlightExclusionError({ reason: "read_failed", cause })),
    );
  });

  const resolveWritableDirectory = Effect.fn("SpotlightExclusion.resolveWritableDirectory")(
    function* () {
      const resolved = yield* fileSystem
        .realPath(serverConfig.baseDir)
        .pipe(
          Effect.mapError(
            (cause) => new SpotlightExclusionError({ reason: "invalid_directory", cause }),
          ),
        );
      const info = yield* fileSystem
        .stat(resolved)
        .pipe(
          Effect.mapError(
            (cause) => new SpotlightExclusionError({ reason: "invalid_directory", cause }),
          ),
        );
      if (info.type !== "Directory") {
        return yield* new SpotlightExclusionError({ reason: "invalid_directory" });
      }
      return normalizePosixPath(resolved);
    },
  );

  const getStatus = Effect.fn("SpotlightExclusion.getStatus")(function* () {
    if (hostPlatform !== "darwin") {
      return {
        available: false,
        directory: normalizePosixPath(serverConfig.baseDir),
        excluded: false,
        excludedByParent: null,
      } satisfies SpotlightExclusionStatus;
    }
    const directory = yield* fileSystem.realPath(serverConfig.baseDir).pipe(
      Effect.map(normalizePosixPath),
      Effect.orElseSucceed(() => normalizePosixPath(serverConfig.baseDir)),
    );
    const list = yield* listExclusions();
    if (!list.ok) {
      if (list.code === "unavailable") {
        return {
          available: false,
          directory,
          excluded: false,
          excludedByParent: null,
        } satisfies SpotlightExclusionStatus;
      }
      return yield* new SpotlightExclusionError({ reason: "read_failed" });
    }
    return buildStatus(directory, list.exclusions);
  });

  const setExcluded = Effect.fn("SpotlightExclusion.setExcluded")(function* (
    input: ServerSetSpotlightExclusionInput,
  ) {
    yield* Effect.annotateCurrentSpan({ excluded: input.excluded });
    if (hostPlatform !== "darwin") {
      return yield* new SpotlightExclusionError({ reason: "unsupported" });
    }
    const directory = yield* resolveWritableDirectory();
    const initial = yield* listExclusions();
    if (!initial.ok) {
      return yield* new SpotlightExclusionError({
        reason: initial.code === "unavailable" ? "unavailable" : "read_failed",
      });
    }
    const currentStatus = buildStatus(directory, initial.exclusions);
    if (currentStatus.excluded === input.excluded) {
      return currentStatus;
    }

    const stdout = yield* runScript(["set", directory, input.excluded ? "1" : "0"], "write_failed");
    const updated = yield* decodeJxaSetResult(stdout).pipe(
      Effect.mapError((cause) => new SpotlightExclusionError({ reason: "write_failed", cause })),
    );
    if (!updated.ok) {
      if (updated.code === "unavailable") {
        return yield* new SpotlightExclusionError({ reason: "unavailable" });
      }
      if (updated.code === "read-failed") {
        return yield* new SpotlightExclusionError({ reason: "read_failed" });
      }
      return yield* new SpotlightExclusionError({
        reason: "write_failed",
        ...(updated.status === undefined ? {} : { status: updated.status }),
      });
    }

    const beforeNormalized = updated.before.map(normalizePosixPath);
    const afterNormalized = updated.after.map(normalizePosixPath);
    const afterSet = new Set(afterNormalized);
    const applied = input.excluded ? afterSet.has(directory) : !afterSet.has(directory);
    const unrelatedPreserved = beforeNormalized
      .filter((entry) => entry !== directory)
      .every((entry) => afterSet.has(entry));
    if (!applied || !unrelatedPreserved) {
      return yield* new SpotlightExclusionError({ reason: "verification_failed" });
    }

    return buildStatus(directory, updated.after);
  }, writePermit.withPermits(1));

  return SpotlightExclusion.of({
    getStatus: getStatus(),
    setExcluded,
  });
});

export const layer = Layer.effect(SpotlightExclusion, make);
