/** Fork settings fields, spread into the upstream schemas in settings.ts. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DEFAULT_JCODE_ASCII_ANIMATION, JcodeAsciiAnimation } from "./jcodeAsciiAnimation.ts";

export const ForkClientSettingsFields = {
  // Floating ASCII companion in the web and desktop client. Off by default.
  petEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  jcodeAsciiAnimation: JcodeAsciiAnimation.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_JCODE_ASCII_ANIMATION)),
  ),
};

export const ForkClientSettingsPatchFields = {
  petEnabled: Schema.optionalKey(Schema.Boolean),
  jcodeAsciiAnimation: Schema.optionalKey(JcodeAsciiAnimation),
};

export const ForkClaudeSettingsFields = {
  // See apps/server/src/provider/fork/claudeMcpAuto.ts.
  autoMcpServers: Schema.optionalKey(Schema.Boolean).pipe(
    Schema.annotateKey({
      title: "Load MCP servers on demand",
      description:
        "Start sessions with only the MCP servers this project uses. The agent turns on others when it needs them.",
      providerSettingsForm: { control: "switch", clearWhenEmpty: "omit" },
    }),
  ),
};
