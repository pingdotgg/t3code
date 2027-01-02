/**
 * Lists Kiro skills for the `/` and `$` menus from the SKILL.md folders Kiro
 * reads. Kiro reports skills only to a running session, and a session starts
 * the user's MCP servers, so none is opened for a composer menu.
 *
 * @module provider-kiro/server/skills
 */
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseYamlDocument } from "yaml";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1_024;
/** The first Kiro CLI that loads `.agents/skills` and repairs invalid front matter. */
const NEW_SKILL_LOADER_CLI_VERSION = "3.7.1";

const decodeSkillFrontmatter = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.String, description: Schema.String }),
);

function parseYaml(source: string): unknown {
  try {
    return parseYamlDocument(source);
  } catch {
    return undefined;
  }
}

/**
 * Quotes each top-level `key: value` line that is invalid YAML by itself, such
 * as `description: Use for: anything`. Like Kiro, it leaves nested lines and
 * values that open with a quote or a YAML indicator alone. `yaml` does not
 * reject `description: {x}: y` but reads a second, empty key from it.
 */
const quoteInvalidValues = (yaml: string): string =>
  yaml.replace(/^([\w.-]+:[ \t]+)([^\s"'|>*!].*)$/gm, (line, key: string, value: string) =>
    Object.keys(parseYaml(line) ?? {}).length === 1 ? line : key + JSON.stringify(value),
  );

/**
 * Reads SKILL.md as Kiro does: the file opens with `---`, the YAML runs to the
 * closing `---` or the end of the file, and a skill without a valid `name` and
 * a `description` is not loaded. `repairsYaml` is Kiro's second try at invalid
 * YAML, which it makes only when there is a closing `---`.
 */
function parseKiroSkill(
  contents: string,
  repairsYaml: boolean,
): { readonly name: string; readonly description: string } | undefined {
  const opening = /^---[ \t]*\r?\n/.exec(contents);
  if (opening === null) return undefined;
  const rest = contents.slice(opening[0].length);
  const closing = /^---[ \t]*\r?$/m.exec(rest);
  const yaml = closing === null ? rest : rest.slice(0, closing.index);
  const frontmatter =
    Option.getOrUndefined(decodeSkillFrontmatter(parseYaml(yaml))) ??
    (repairsYaml && closing !== null
      ? Option.getOrUndefined(decodeSkillFrontmatter(parseYaml(quoteInvalidValues(yaml))))
      : undefined);
  if (frontmatter === undefined) return undefined;
  const { name } = frontmatter;
  // Kiro shows a block description on one line.
  const description = frontmatter.description.replace(/\s+/g, " ").trim();
  return SKILL_NAME.test(name) &&
    name.length <= MAX_NAME_LENGTH &&
    description.length > 0 &&
    description.length <= MAX_DESCRIPTION_LENGTH
    ? { name, description }
    : undefined;
}

const readSkillsRoot = Effect.fn("KiroSkills.readSkillsRoot")(function* (
  directory: string,
  scope: "user" | "project",
  repairsYaml: boolean,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A missing root, a stray file and an unreadable SKILL.md are all "no skill here".
  const folders = yield* fileSystem
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): Array<string> => []));
  const skills: Array<ServerProviderSkill> = [];
  for (const folder of folders.toSorted()) {
    const skillPath = path.join(directory, folder, "SKILL.md");
    const contents = yield* Effect.option(fileSystem.readFileString(skillPath));
    const skill = Option.isSome(contents) ? parseKiroSkill(contents.value, repairsYaml) : undefined;
    if (skill !== undefined) skills.push({ ...skill, path: skillPath, scope, enabled: true });
  }
  return skills;
});

/**
 * The skills a Kiro session in `cwd` loads: cloud, then the user's, then the
 * workspace's own (no parent folder), `.agents/skills` before `.kiro/skills`.
 * `KIRO_HOME` replaces `~/.kiro` but not `~/.agents`. A later skill replaces a
 * same-named earlier one in its place, as in Kiro's list.
 */
export const discoverKiroSkills = Effect.fn("discoverKiroSkills")(function* (input: {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  /** `kiro-cli --version`, or null while it is unknown. */
  readonly cliVersion: string | null;
}): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  // Kiro resolves the home folder as Node's `os.homedir()` does, which ignores HOME on Windows.
  const home =
    ((yield* HostProcess.Platform) === "win32"
      ? input.environment.USERPROFILE
      : input.environment.HOME
    )?.trim() || (yield* HostProcess.HomeDirectory);
  const kiroHome = input.environment.KIRO_HOME?.trim() || path.join(home, ".kiro");
  const hasNewLoader =
    input.cliVersion === null ||
    compareSemverVersions(input.cliVersion, NEW_SKILL_LOADER_CLI_VERSION) >= 0;
  const skills = new Map<string, ServerProviderSkill>();
  for (const [folder, scope] of [
    // Kiro's own copy of the account's cloud skills, synced when a session starts.
    [path.join(kiroHome, "cloud-cache", "resolved", "config", "user"), "user"],
    ...(hasNewLoader ? ([[path.join(home, ".agents"), "user"]] as const) : []),
    [kiroHome, "user"],
    ...(hasNewLoader ? ([[path.join(input.cwd, ".agents"), "project"]] as const) : []),
    [path.join(input.cwd, ".kiro"), "project"],
  ] as const) {
    for (const skill of yield* readSkillsRoot(path.join(folder, "skills"), scope, hasNewLoader)) {
      skills.set(skill.name, skill);
    }
  }
  return [...skills.values()];
});
