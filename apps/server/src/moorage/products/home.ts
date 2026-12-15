import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../../config.ts";

/**
 * Whether this server keeps the Products and Projects every app shows. The owner treats the Linux
 * server as the cloud, so a Linux server that runs on its own keeps them, and one inside a desktop
 * app, or on Windows or a Mac, does not. `T3CODE_MOORAGE_PRODUCTS` (true or false) overrides it.
 */
export const keepsProducts = Effect.gen(function* () {
  const told = yield* Config.Boolean("T3CODE_MOORAGE_PRODUCTS").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<boolean>()),
  );
  if (Option.isSome(told)) return told.value;
  const { mode } = yield* ServerConfig.ServerConfig;
  return mode !== "desktop" && (yield* HostProcess.Platform) === "linux";
});

/** A dev version, run from source by the dev runner: its example Projects show made-up Work. */
export const showsExampleWork = Effect.map(
  ServerConfig.ServerConfig,
  ({ devUrl }) => devUrl !== undefined,
);
