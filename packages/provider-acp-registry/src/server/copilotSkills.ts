// Scan Copilot skills on disk so the composer menu populates without spawning an ACP session.

import type { ServerProviderSkill } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/routineSpan";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { fromYaml } from "@t3tools/shared/schemaYaml";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const MAX_ANCESTOR_WALK = 100;
const MAX_SKILL_DEPTH = 10;
const MAX_SKILL_BYTES = ByteSize.bytes(1_000_000);
const MAX_SKILL_SCAN_ENTRIES = 10_000;
const MAX_SKILL_SCAN_STATS = 100_000;
const MAX_SKILL_SCAN_BYTES = ByteSize.bytes(8_000_000);

const decodeYamlUnknown = Schema.decodeUnknownOption(fromYaml(Schema.Unknown));
const decodeLenientJsonRecord = Schema.decodeUnknownOption(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

interface CopilotSkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly userInvocationOnly?: boolean;
  readonly userInvocable?: boolean;
}

interface CopilotSkillScanBudget {
  remainingEntries: number;
  remainingStats: number;
  remainingBytes: bigint;
  exhausted: boolean;
}

const orUndefined = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
): Effect.Effect<A | undefined, never, R> =>
  effect.pipe(
    Effect.map((value): A | undefined => value),
    Effect.catchTags({
      PlatformError: () => Effect.undefined,
    }),
  );

function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
      return true;
    case "false":
    case "no":
    case "off":
      return false;
    default:
      return undefined;
  }
}

function parseSkillFrontmatter(contents: string): CopilotSkillFrontmatter | undefined {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) return {};

  const parsed = decodeYamlUnknown(match[1] ?? "");
  if (Option.isNone(parsed)) return undefined;
  const value = parsed.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;

  const record = value as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
  };
}

const projectAncestorDirectories = Effect.fn("copilotProjectAncestorDirectories")(function* (
  cwd: string,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedStart = (yield* orUndefined(fileSystem.realPath(cwd))) ?? path.resolve(cwd);
  const visited: Array<string> = [];
  let current = resolvedStart;
  for (let step = 0; step < MAX_ANCESTOR_WALK; step++) {
    visited.push(current);
    const gitMarker = yield* orUndefined(fileSystem.stat(path.join(current, ".git")));
    if (gitMarker !== undefined) {
      return visited;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return [resolvedStart];
});

interface CopilotSkillSettings {
  readonly disabledSkills: ReadonlySet<string>;
  readonly skillDirectories: ReadonlyArray<string>;
}

const readCopilotSkillSettings = Effect.fn("readCopilotSkillSettings")(function* (
  configDir: string,
  userHome: string,
  cwd: string | undefined,
): Effect.fn.Return<CopilotSkillSettings, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const raw = yield* orUndefined(fileSystem.readFileString(path.join(configDir, "settings.json")));
  if (raw === undefined) {
    return { disabledSkills: new Set(), skillDirectories: [] };
  }
  const parsed = decodeLenientJsonRecord(raw);
  if (Option.isNone(parsed)) {
    return { disabledSkills: new Set(), skillDirectories: [] };
  }
  const record = parsed.value;
  const disabledSkills = new Set<string>();
  if (Array.isArray(record.disabledSkills)) {
    for (const entry of record.disabledSkills) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        disabledSkills.add(entry.trim().toLowerCase());
      }
    }
  }
  const skillDirectories: Array<string> = [];
  if (Array.isArray(record.skillDirectories)) {
    for (const entry of record.skillDirectories) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (trimmed.length === 0) continue;
      const expanded = expandHomePath(trimmed, userHome);
      skillDirectories.push(
        path.isAbsolute(expanded) ? expanded : cwd ? path.resolve(cwd, expanded) : expanded,
      );
    }
  }
  return { disabledSkills, skillDirectories };
});

const discoverSkillsInRoot = Effect.fn("discoverCopilotSkillsInRoot")(function* (input: {
  readonly directory: string;
  readonly scope: "user" | "project";
  readonly disabledSkills: ReadonlySet<string>;
  readonly budget: CopilotSkillScanBudget;
  readonly scannedRoots: Set<string>;
}): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skills: Array<ServerProviderSkill> = [];
  if (input.budget.exhausted) return skills;
  const rootDirectory = yield* orUndefined(fileSystem.realPath(input.directory));
  if (!rootDirectory) return skills;
  if (input.scannedRoots.has(rootDirectory)) return skills;
  input.scannedRoots.add(rootDirectory);
  const visitedDirectories = new Set<string>();

  const visit = Effect.fn("visitCopilotSkillDirectory", { attributes: routineSpan })(function* (
    directory: string,
    depth: number,
  ): Effect.fn.Return<void, never> {
    if (input.budget.exhausted) return;
    const resolvedDirectory = yield* orUndefined(fileSystem.realPath(directory));
    if (!resolvedDirectory || visitedDirectories.has(resolvedDirectory)) {
      return;
    }
    visitedDirectories.add(resolvedDirectory);
    // Outside-root symlinks expose only their own SKILL.md; never traverse the target tree.
    const insideRoot =
      resolvedDirectory === rootDirectory ||
      resolvedDirectory.startsWith(`${rootDirectory}${path.sep}`);

    if (input.budget.remainingStats === 0) {
      input.budget.exhausted = true;
      return;
    }
    input.budget.remainingStats -= 1;
    const skillPath = path.join(directory, "SKILL.md");
    const skillInfo = yield* orUndefined(fileSystem.stat(skillPath));
    if (skillInfo?.type === "File") {
      let frontmatter: CopilotSkillFrontmatter | undefined = {};
      if (skillInfo.size <= MAX_SKILL_BYTES && skillInfo.size <= input.budget.remainingBytes) {
        const contents = yield* orUndefined(fileSystem.readFileString(skillPath));
        if (contents !== undefined) {
          input.budget.remainingBytes -= skillInfo.size;
          frontmatter = parseSkillFrontmatter(contents);
        }
      }
      const name = frontmatter?.name || path.basename(directory).trim();
      if (frontmatter !== undefined && name) {
        skills.push({
          name,
          path: skillPath,
          scope: input.scope,
          enabled: !input.disabledSkills.has(name.toLowerCase()),
          ...(frontmatter.description ? { description: frontmatter.description } : {}),
          ...(frontmatter.userInvocationOnly ? { userInvocationOnly: true } : {}),
          ...(frontmatter.userInvocable === false ? { userInvocable: false } : {}),
        });
      }
    }

    if (!insideRoot) return;
    const entries = yield* orUndefined(fileSystem.readDirectory(directory));
    if (!entries) return;
    for (const entry of [...entries].sort()) {
      if (entry === "node_modules") continue;
      if (input.budget.remainingStats === 0) {
        input.budget.exhausted = true;
        return;
      }
      input.budget.remainingStats -= 1;
      const child = path.join(directory, entry);
      const info = yield* orUndefined(fileSystem.stat(child));
      if (info?.type !== "Directory") continue;
      if (depth >= MAX_SKILL_DEPTH) continue;
      if (input.budget.remainingEntries === 0) {
        input.budget.exhausted = true;
        return;
      }
      input.budget.remainingEntries -= 1;
      yield* visit(child, depth + 1);
    }
  });

  yield* visit(rootDirectory, 0);
  return skills;
});

export const discoverCopilotSkills = Effect.fn("discoverCopilotSkills")(function* (
  cwd?: string,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const userHome =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const rawCopilotHome = environment.COPILOT_HOME?.trim();
  const copilotHome = rawCopilotHome ? expandHomePath(rawCopilotHome, userHome) : undefined;
  const copilotConfigDir = copilotHome ?? path.join(userHome, ".copilot");
  const settings = yield* readCopilotSkillSettings(copilotConfigDir, userHome, cwd);

  const projectDirs = cwd ? yield* projectAncestorDirectories(cwd) : [];
  const roots: Array<{ readonly directory: string; readonly scope: "user" | "project" }> = [
    ...projectDirs.flatMap((base) => [
      { directory: path.join(base, ".github", "skills"), scope: "project" as const },
      { directory: path.join(base, ".agents", "skills"), scope: "project" as const },
      { directory: path.join(base, ".claude", "skills"), scope: "project" as const },
    ]),
    // When COPILOT_HOME is set, Copilot CLI reads only `<COPILOT_HOME>/skills` for personal skills.
    ...(copilotHome !== undefined
      ? [{ directory: path.join(copilotHome, "skills"), scope: "user" as const }]
      : [
          { directory: path.join(userHome, ".copilot", "skills"), scope: "user" as const },
          { directory: path.join(userHome, ".agents", "skills"), scope: "user" as const },
        ]),
    ...settings.skillDirectories.map((directory) => ({ directory, scope: "user" as const })),
  ];

  const skillsByName = new Map<string, ServerProviderSkill>();
  const budget: CopilotSkillScanBudget = {
    remainingEntries: MAX_SKILL_SCAN_ENTRIES,
    remainingStats: MAX_SKILL_SCAN_STATS,
    remainingBytes: MAX_SKILL_SCAN_BYTES,
    exhausted: false,
  };
  const scannedRoots = new Set<string>();
  for (const root of roots) {
    if (budget.exhausted) break;
    const discovered = yield* discoverSkillsInRoot({
      ...root,
      disabledSkills: settings.disabledSkills,
      budget,
      scannedRoots,
    });
    for (const skill of discovered) {
      const key = skill.name.toLowerCase();
      if (!skillsByName.has(key)) skillsByName.set(key, skill);
    }
  }
  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});

/** Preserve richer filesystem metadata while adding live-only skills (such as Copilot plugins). */
export function mergeCopilotWorkspaceSkills(
  discovered: ReadonlyArray<ServerProviderSkill>,
  liveForCwd: ReadonlyArray<ServerProviderSkill> | undefined,
): ReadonlyArray<ServerProviderSkill> {
  if (liveForCwd === undefined || liveForCwd.length === 0) return discovered;
  const merged = new Map<string, ServerProviderSkill>();
  for (const skill of discovered) {
    merged.set(skill.name.toLowerCase(), skill);
  }
  for (const skill of liveForCwd) {
    const key = skill.name.toLowerCase();
    if (!merged.has(key)) merged.set(key, skill);
  }
  return [...merged.values()].sort((left, right) => left.name.localeCompare(right.name));
}
