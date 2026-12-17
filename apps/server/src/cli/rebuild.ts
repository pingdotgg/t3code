import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Command, GlobalFlag } from "effect/cli";

import * as SourceRebuild from "../cloud/SourceRebuild.ts";
import * as ServerConfig from "../config.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

export const rebuildCommand = Command.make("rebuild", projectLocationFlags).pipe(
  Command.withDescription(
    "Rebuild and restart a source-installed production server independently of the calling terminal or agent (Linux/systemd).",
  ),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      const result = yield* SourceRebuild.SourceRebuild.pipe(
        Effect.flatMap((service) => service.request()),
        Effect.provide(SourceRebuild.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
      );
      yield* Console.log(
        `Rebuild scheduled: ${result.unit}\nLog: ${result.logPath}\nStatus: ${result.statusPath}\nThe connection will drop when the build succeeds and the server restarts.`,
      );
    }),
  ),
);
