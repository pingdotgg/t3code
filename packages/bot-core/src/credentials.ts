import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { BOT_CREDENTIAL_FILE_MODE } from "./constants.ts";

/**
 * Atomic writes preserve an existing file's mode, which is correct for settings
 * but wrong for credentials: replacing a loosely permissioned file must not
 * keep it broadly readable.
 */
export const writeBotCredentialFile = Effect.fn("writeBotCredentialFile")(function* (input: {
  readonly filePath: string;
  readonly contents: string;
}) {
  yield* writeFileStringAtomically(input);
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.chmod(input.filePath, BOT_CREDENTIAL_FILE_MODE);
});
