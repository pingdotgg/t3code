import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

export const resolveOpenCodeHome = Effect.fn("resolveOpenCodeHome")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const platform = yield* HostProcess.Platform;
  return (
    (platform === "win32" ? environment.USERPROFILE : environment.HOME) ||
    (yield* HostProcess.HomeDirectory)
  );
});
