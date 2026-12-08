/**
 * Scans Kiro's SKILL.md folders for the `$` picker; Kiro lists skills only after
 * `session/new`, which starts MCP servers. `$name` needs no rewrite: Kiro V3
 * loads the skill for `$name` and `/name` alike.
 */
import type { ServerProviderSkill } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { parse as parseYaml } from "yaml";

/**
 * Kiro's skill roots, highest priority first (kiro.dev/docs/skills): a
 * workspace skill wins over a global one with the same name, and within one
 * scope `.kiro/skills` wins over `.agents/skills` (Kiro CLI 3.7.1+).
 */
const KIRO_SKILL_ROOTS = [
  { base: "workspace", relative: ".kiro/skills", scope: "project" },
  { base: "workspace", relative: ".agents/skills", scope: "project" },
  { base: "home", relative: ".kiro/skills", scope: "user" },
  { base: "home", relative: ".agents/skills", scope: "user" },
] as const;

const FRONTMATTER_PATTERN = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
// A frontmatter block is short; a huge SKILL.md is not read past this.
const MAX_SKILL_BYTES = 256 * 1024;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

/** The skill's `name` and `description`; a skill without frontmatter is named by its folder. */
export function parseKiroSkillMetadata(
  contents: string,
  folderName: string,
): { readonly name: string; readonly description?: string } | undefined {
  const match = FRONTMATTER_PATTERN.exec(contents);
  let frontmatter: unknown;
  if (match) {
    try {
      frontmatter = parseYaml(match[1] ?? "");
    } catch {
      return undefined;
    }
  }
  const fields =
    typeof frontmatter === "object" && frontmatter !== null
      ? (frontmatter as Record<string, unknown>)
      : {};
  const name = nonEmptyString(fields.name) ?? folderName;
  if (name.includes("/") || name.includes("\\") || /\s/.test(name)) return undefined;
  const description = nonEmptyString(fields.description);
  return description === undefined ? { name } : { name, description };
}

const discoverSkillsInRoot = Effect.fn("discoverKiroSkillsInRoot")(function* (
  directory: string,
  scope: string,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fileSystem
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const skills: Array<ServerProviderSkill> = [];
  for (const entry of [...entries].sort()) {
    if (entry.startsWith(".")) continue;
    const skillPath = path.join(directory, entry, "SKILL.md");
    // stat follows symlinks, so a linked skill folder or SKILL.md counts.
    const info = yield* fileSystem.stat(skillPath).pipe(Effect.option);
    if (info._tag === "None" || info.value.type !== "File") continue;
    const contents = yield* fileSystem.readFile(skillPath).pipe(
      Effect.map((bytes) => new TextDecoder().decode(bytes.subarray(0, MAX_SKILL_BYTES))),
      Effect.option,
    );
    if (contents._tag === "None") continue;
    const metadata = parseKiroSkillMetadata(contents.value, entry);
    if (metadata === undefined) continue;
    skills.push({
      name: metadata.name,
      path: skillPath,
      scope,
      enabled: true,
      ...(metadata.description === undefined ? {} : { description: metadata.description }),
    });
  }
  return skills;
});

/** Kiro's skills for `cwd`, one per name, in priority order. */
export const discoverKiroSkills = Effect.fn("discoverKiroSkills")(function* (input: {
  readonly cwd: string;
  readonly home: string;
}): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const seen = new Set<string>();
  const skills: Array<ServerProviderSkill> = [];
  for (const root of KIRO_SKILL_ROOTS) {
    const base = root.base === "workspace" ? input.cwd : input.home;
    for (const skill of yield* discoverSkillsInRoot(path.join(base, root.relative), root.scope)) {
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      skills.push(skill);
    }
  }
  return skills;
});
