import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AcpProcessExitedError } from "effect-acp/errors";

const isStorageFullExit = Schema.is(
  Schema.TaggedStruct("AcpProcessExitedError", {
    cause: Schema.Struct({ reason: Schema.Literal("storageFull") }),
  }),
);

// agy redirects diagnostics to its per-process log. A Go stack dump can follow the abort, and
// when the log shares the full disk, writes stop before the abort is recorded.
const diskFullBeforeExit = Effect.fnUntraced(
  function* (logFile: string) {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.open(logFile);
    const size = Number((yield* file.stat).size);
    const limit = 256 * 1024;
    const bytes = yield* file.readAlloc(limit, { position: BigInt(Math.max(0, size - limit)) });
    if (Option.isNone(bytes)) return false;
    const log = new TextDecoder().decode(bytes.value);
    const abort = log.lastIndexOf("\nSIGABRT: abort");
    const end = abort >= 0 ? abort : log.length;
    return /^[EW]\d{4} .*\.go:\d+\] .*: (?:no space left on device|database or disk is full)$/mu.test(
      log.slice(Math.max(0, end - 8192), end),
    );
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

export const diagnoseAntigravityExit = Effect.fnUntraced(function* (
  error: AcpProcessExitedError,
  logFile: string | undefined,
) {
  if (error.code !== 2 || !logFile || !(yield* diskFullBeforeExit(logFile))) return yield* error;
  return yield* new AcpProcessExitedError({
    ...error,
    cause: { reason: "storageFull", cause: error.cause },
  });
});

export const antigravityPromptFailure = (cause: unknown) =>
  isStorageFullExit(cause)
    ? makeProviderFailure({
        class: "provider_error",
        code: "provider_storage_full",
        message:
          "Antigravity could not save the turn because its disk or database was full. Check free space on the machine running AgentVela before retrying.",
        retryable: false,
      })
    : undefined;
