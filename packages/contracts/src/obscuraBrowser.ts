import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedString } from "./baseSchemas.ts";

// Fork: the server browser runs on Obscura instead of Chromium when its binary is installed.
// See apps/server/src/preview/fork/obscuraEngine.ts.
export const ObscuraBrowserSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /** Empty means Obscura's installer default, `~/.local/bin/obscura`. */
  binaryPath: TrimmedString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
});
export type ObscuraBrowserSettings = typeof ObscuraBrowserSettings.Type;

export const ObscuraBrowserSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
});
