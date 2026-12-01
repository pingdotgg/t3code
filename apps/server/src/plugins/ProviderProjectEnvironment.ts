import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { PluginManifest } from "@t3tools/contracts";
import type { ProcessRunner } from "../processRunner.ts";

const decodeEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
);

function mayApplyVariable(name: string): boolean {
  return (
    /^[A-Za-z_][A-Za-z_0-9]*$/.test(name) &&
    !/^(?:T3|DIRENV_|NODE_|LD_|DYLD_|BASH_ENV$|ENV$|ELECTRON_|PATH$|HOME$)/i.test(name)
  );
}

export const resolveProviderProjectEnvironment = Effect.fn("ProviderProjectEnvironment.resolve")(
  function* (input: {
    readonly cwd: string | undefined;
    readonly environment: NodeJS.ProcessEnv;
    readonly manifests: ReadonlyArray<PluginManifest>;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly runner: ProcessRunner["Service"];
  }) {
    const allowed = input.manifests.flatMap(
      (manifest) => manifest.contributes?.providerTools?.direnvProjects ?? [],
    );
    if (input.cwd === undefined || allowed.length === 0) return input.environment;
    const fs = input.fileSystem;
    const cwd = yield* fs.realPath(input.cwd).pipe(Effect.orElseSucceed(() => undefined));
    if (cwd === undefined) return input.environment;
    const roots = yield* Effect.forEach(
      allowed.filter((entry) => input.path.isAbsolute(entry)),
      (entry) => fs.realPath(entry).pipe(Effect.orElseSucceed(() => undefined)),
    );
    if (!roots.includes(cwd) || !(yield* fs.exists(input.path.join(cwd, ".envrc")))) {
      return input.environment;
    }

    const result = yield* input.runner.run({
      command: "direnv",
      args: ["export", "json"],
      cwd,
      timeout: "15 seconds",
      maxOutputBytes: 64 * 1024,
    });
    if (result.code !== 0) return input.environment;
    const changed = yield* decodeEnvironment(result.stdout);
    const environment = { ...input.environment };
    for (const [name, value] of Object.entries(changed)) {
      if (!mayApplyVariable(name)) continue;
      if (value === null) delete environment[name];
      else environment[name] = value;
    }
    return environment;
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch(() =>
        Effect.logDebug("Could not load the project's approved direnv configuration.").pipe(
          Effect.as(input.environment),
        ),
      ),
    ),
);
