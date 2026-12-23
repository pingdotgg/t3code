import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PI_ARGUMENTS_WITH_VALUES } from "./mcpInjection.ts";
import { piHome } from "./usage.ts";

const decodeTrust = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.NullOr(Schema.Boolean))),
);
const decodeSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ defaultProjectTrust: Schema.optional(Schema.Unknown) })),
);

/**
 * `--skill` arguments for the skills in a thread's tracked folders. Pi loads `--skill` paths without
 * asking for trust, so only folders Pi itself would trust are passed: by launch argument, then the
 * nearest decision in trust.json, then `defaultProjectTrust`.
 */
export const piTrackedSkillArgs = Effect.fn("piTrackedSkillArgs")(function* (
  launchArgs: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  extraRoots: ReadonlyArray<string>,
) {
  if (extraRoots.length === 0) return [];
  const flags = launchArgs.filter(
    (_, index) => !PI_ARGUMENTS_WITH_VALUES.has(launchArgs[index - 1] ?? ""),
  );
  if (flags.includes("--no-skills") || flags.includes("-ns")) return [];
  const trustFlag = flags.findLast((arg) =>
    ["--approve", "-a", "--no-approve", "-na"].includes(arg),
  );
  const approved =
    trustFlag === undefined ? undefined : trustFlag === "--approve" || trustFlag === "-a";
  if (approved === false) return [];

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = piHome(environment, yield* HostProcess.HomeDirectory, yield* HostProcess.Platform);
  const agentDir = environment.PI_CODING_AGENT_DIR
    ? path.resolve(expandHomePath(environment.PI_CODING_AGENT_DIR, home))
    : path.join(home, ".pi", "agent");
  const readAgentFile = (name: string) =>
    fileSystem.readFileString(path.join(agentDir, name)).pipe(Effect.orElseSucceed(() => ""));
  const decisions = Option.getOrElse(
    decodeTrust(yield* readAgentFile("trust.json")),
    (): Readonly<Record<string, boolean | null>> => ({}),
  );
  const trustedByDefault =
    Option.getOrUndefined(decodeSettings(yield* readAgentFile("settings.json")))
      ?.defaultProjectTrust === "always";
  const isTrusted = (folder: string): boolean => {
    const decision = decisions[folder];
    if (typeof decision === "boolean") return decision;
    const parent = path.dirname(folder);
    return parent === folder ? trustedByDefault : isTrusted(parent);
  };

  const args: string[] = [];
  for (const root of extraRoots) {
    const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    if (approved !== true && !isTrusted(realRoot)) continue;
    for (const directory of [
      path.join(root, ".pi", "skills"),
      path.join(root, ".agents", "skills"),
    ])
      if (yield* fileSystem.exists(directory).pipe(Effect.orElseSucceed(() => false)))
        args.push("--skill", directory);
  }
  return args;
});
