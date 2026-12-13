import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SignOptions } from "@electron/osx-sign";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class ForkSigningError extends Schema.TaggedError<ForkSigningError>()("ForkSigningError", {
  exitCode: Schema.Number,
}) {}

const signApp = Effect.fn("ForkMacSigning.signApp")(function* (app: string) {
  const identity = yield* Config.String("T3CODE_FORK_MAC_IDENTITY");
  const keychain = yield* Config.String("T3CODE_FORK_MAC_KEYCHAIN");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const frameworks = path.join(app, "Contents", "Frameworks");
  const helpers = (yield* fs.readDirectory(frameworks))
    .filter((name) => name.endsWith(".app"))
    .map((name) => path.join(frameworks, name));
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      "/usr/bin/codesign",
      ["--force", "--keychain", keychain, "--sign", identity, "--timestamp=none", ...helpers, app],
      { stderr: "inherit" },
    ),
  );
  if (exitCode !== 0) return yield* new ForkSigningError({ exitCode });
});

export default function sign({ app }: SignOptions): Promise<void> {
  return signApp(app).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
}
