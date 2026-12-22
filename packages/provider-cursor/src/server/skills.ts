// Scan skills without opening an ACP session and starting its MCP servers.

import type { ServerProviderSkill } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import { compareEntryNames, resolveEntryType } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  SKILL_MENTION_PATTERN,
  SKILL_TRAILING_BOUNDARY,
} from "@t3tools/shared/composerInlineTokens";
import { SCRIPT_PUNCTUATION } from "@t3tools/shared/markdownLinks";
import { routineSpan } from "@t3tools/shared/routineSpan";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const HAS_SKILL_MENTION_PATTERN = new RegExp(SKILL_MENTION_PATTERN.source, "u");
const SLASH_SKILL_PATTERN = new RegExp(
  `(?:^|\\s|${SCRIPT_PUNCTUATION.source})\\/([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);
const MAX_SKILL_DEPTH = 10;
const MAX_SKILL_BYTES = ByteSize.bytes(1_000_000);
const MAX_SKILL_SCAN_ENTRIES = 10_000;
const MAX_SKILL_SCAN_STATS = 100_000;
const MAX_SKILL_SCAN_BYTES = ByteSize.bytes(8_000_000);

interface CursorSkillFrontmatter {
  readonly description?: string;
  readonly displayName?: string;
  readonly userInvocationOnly?: boolean;
  readonly userInvocable?: boolean;
  readonly cliVisible: boolean;
}

interface CursorSkillScanBudget {
  remainingEntries: number;
  remainingStats: number;
  remainingBytes: bigint;
  exhausted: boolean;
  incomplete: boolean;
}

class CursorSkillsProbeError extends Schema.TaggedError<CursorSkillsProbeError>()(
  "CursorSkillsProbeError",
  {
    reason: Schema.Literals(["scan-budget-exhausted", "filesystem-error"]),
    cwd: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const location = this.cwd === undefined ? "" : ` for '${this.cwd}'`;
    return `Cursor skill discovery${location} was incomplete (${this.reason}).`;
  }
}

const isSymlinkLoop = ({ reason }: PlatformError.PlatformError) =>
  reason._tag === "BadResource" &&
  typeof reason.cause === "object" &&
  reason.cause !== null &&
  "code" in reason.cause &&
  reason.cause.code === "ELOOP";

const orUndefined = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
  budget?: CursorSkillScanBudget,
): Effect.Effect<A | undefined, never, R> =>
  effect.pipe(
    Effect.map((value): A | undefined => value),
    Effect.catchTags({
      PlatformError: (error) => {
        // A symlink loop (ELOOP, mapped to BadResource) resolves nowhere, like a dangling link.
        const unresolved = error.reason._tag === "NotFound" || isSymlinkLoop(error);
        if (!unresolved && budget) budget.incomplete = true;
        return Effect.void.pipe(Effect.as(undefined));
      },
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

type ParseYamlDocument = typeof import("yaml").parse;

function parseSkillFrontmatter(
  frontmatter: string,
  parseYamlDocument: ParseYamlDocument,
): CursorSkillFrontmatter | undefined {
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(frontmatter);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;

  const record = parsed as Record<string, unknown>;
  const metadata =
    typeof record.metadata === "object" && record.metadata !== null
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  const rawSurfaces = metadata?.surfaces;
  const surfaces = Array.isArray(rawSurfaces)
    ? rawSurfaces.filter((surface): surface is string => typeof surface === "string")
    : typeof rawSurfaces === "string"
      ? rawSurfaces.split(",")
      : [];
  const description = typeof record.description === "string" ? record.description.trim() : "";
  const displayName = typeof record.name === "string" ? record.name.trim() : "";
  return {
    cliVisible:
      surfaces.length === 0 || surfaces.some((surface) => surface.trim().toLowerCase() === "cli"),
    ...(description ? { description } : {}),
    ...(displayName ? { displayName } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
  };
}

const discoverSkillsInRoot = Effect.fn("discoverCursorSkillsInRoot")(function* (input: {
  readonly directory: string;
  readonly scope: "user" | "project" | "system";
  readonly budget: CursorSkillScanBudget;
  readonly scannedRoots: Set<string>;
}): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skills: ServerProviderSkill[] = [];
  if (input.budget.exhausted) return skills;
  const rootDirectory = yield* orUndefined(fileSystem.realPath(input.directory), input.budget);
  if (!rootDirectory) return skills;
  // Symlinked roots may share a tree; do not charge its scan budget twice.
  if (input.scannedRoots.has(rootDirectory)) return skills;
  input.scannedRoots.add(rootDirectory);
  const visitedDirectories = new Set<string>();

  const visit = Effect.fn("visitCursorSkillDirectory", { attributes: routineSpan })(function* (
    directory: string,
    depth: number,
    knownRealPath?: string,
  ): Effect.fn.Return<void, never> {
    if (input.budget.exhausted) return;
    const resolvedDirectory =
      knownRealPath ?? (yield* orUndefined(fileSystem.realPath(directory), input.budget));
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
    const skillInfo = yield* orUndefined(fileSystem.stat(skillPath), input.budget);
    if (skillInfo?.type === "File") {
      let frontmatter: CursorSkillFrontmatter | undefined = { cliVisible: true };
      if (skillInfo.size <= MAX_SKILL_BYTES && skillInfo.size <= input.budget.remainingBytes) {
        const contents = yield* orUndefined(fileSystem.readFileString(skillPath));
        if (contents !== undefined) {
          input.budget.remainingBytes -= skillInfo.size;
          const match = FRONTMATTER_PATTERN.exec(contents);
          frontmatter = match
            ? parseSkillFrontmatter(
                match[1] ?? "",
                (yield* Effect.promise(() => import("yaml"))).parse,
              )
            : { cliVisible: true };
        }
      }
      const name = path.basename(directory).trim();
      if (frontmatter?.cliVisible && name) {
        skills.push({
          name,
          path: skillPath,
          scope: input.scope,
          enabled: true,
          ...(frontmatter.displayName && frontmatter.displayName !== name
            ? { displayName: frontmatter.displayName }
            : {}),
          ...(frontmatter.description ? { description: frontmatter.description } : {}),
          ...(frontmatter.userInvocationOnly ? { userInvocationOnly: true } : {}),
          ...(frontmatter.userInvocable === false ? { userInvocable: false } : {}),
        });
      }
    }

    if (!insideRoot) {
      return;
    }
    const entries = yield* orUndefined(fileSystem.readDirectoryEntries(directory), input.budget);
    if (!entries) {
      return;
    }
    for (const { name: entry, type } of entries.toSorted(compareEntryNames)) {
      // Installed dependencies can exhaust the shared budget and hide unrelated skills.
      if (entry === "node_modules") continue;
      // Files spend no directory budget, so a separate cap keeps a huge file tree bounded.
      if (input.budget.remainingStats === 0) {
        input.budget.exhausted = true;
        return;
      }
      input.budget.remainingStats -= 1;
      if (type === "File") continue;
      const child = path.join(directory, entry);
      const childType = yield* orUndefined(resolveEntryType(fileSystem, child, type), input.budget);
      // Only directories can hold skills, so only they spend the budget: a skill
      // shipping many ordinary files must not hide its siblings.
      if (childType !== "Directory") continue;
      if (depth >= MAX_SKILL_DEPTH) continue;
      if (input.budget.remainingEntries === 0) {
        input.budget.exhausted = true;
        return;
      }
      input.budget.remainingEntries -= 1;
      // Keep the alias for skill paths, but track ordinary children by their resolved parent.
      const knownChildPath = type === "Directory" ? path.join(resolvedDirectory, entry) : undefined;
      yield* visit(child, depth + 1, knownChildPath);
    }
  });

  yield* visit(rootDirectory, 0, rootDirectory);
  return skills;
});

/** Like the Cursor SDK, treats the Git root as the workspace; closest directory first. */
const resolveProjectSkillDirectories = Effect.fn("resolveCursorProjectSkillDirectories")(function* (
  cwd: string,
  userHome: string,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const start = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
  const resolvedUserHome = yield* fileSystem
    .realPath(userHome)
    .pipe(Effect.orElseSucceed(() => path.resolve(userHome)));

  const ancestors: Array<string> = [];
  let current = start;
  while (true) {
    ancestors.push(current);
    const isGitRoot = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isGitRoot) {
      // Keep userHome skills scoped as "user" when $HOME itself is a dotfiles repo.
      return ancestors.filter((directory, index) => index === 0 || directory !== resolvedUserHome);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return [start];
    }
    current = parent;
  }
});

const inspectCursorSkills = Effect.fn("inspectCursorSkills")(function* (
  cwd?: string,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const path = yield* Path.Path;
  const userHome =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const rootsBelow = (base: string, scope: "user" | "project") => [
    { directory: path.join(base, ".cursor", "skills"), scope },
    { directory: path.join(base, ".agents", "skills"), scope },
    { directory: path.join(base, ".codex", "skills"), scope },
    { directory: path.join(base, ".claude", "skills"), scope },
  ];
  const projectDirectories = cwd ? yield* resolveProjectSkillDirectories(cwd, userHome) : [];
  const roots = [
    ...projectDirectories.flatMap((directory) => rootsBelow(directory, "project")),
    ...rootsBelow(userHome, "user"),
    // Cursor syncs its built-in skills here; same-named user and project skills win.
    { directory: path.join(userHome, ".cursor", "skills-cursor"), scope: "system" as const },
  ];

  const skillsByName = new Map<string, ServerProviderSkill>();
  const budget: CursorSkillScanBudget = {
    remainingEntries: MAX_SKILL_SCAN_ENTRIES,
    remainingStats: MAX_SKILL_SCAN_STATS,
    remainingBytes: MAX_SKILL_SCAN_BYTES,
    exhausted: false,
    incomplete: false,
  };
  const scannedRoots = new Set<string>();
  for (const root of roots) {
    if (budget.exhausted) break;
    const skills = yield* discoverSkillsInRoot({ ...root, budget, scannedRoots });
    for (const skill of skills) {
      if (!skillsByName.has(skill.name)) skillsByName.set(skill.name, skill);
    }
  }
  return {
    skills: [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name)),
    failureReason: budget.exhausted
      ? ("scan-budget-exhausted" as const)
      : budget.incomplete
        ? ("filesystem-error" as const)
        : undefined,
  };
});

export const discoverCursorSkills = Effect.fn("discoverCursorSkills")(function* (
  cwd?: string,
  environment: NodeJS.ProcessEnv = process.env,
) {
  return (yield* inspectCursorSkills(cwd, environment)).skills;
});

export const probeCursorSkills = Effect.fn("probeCursorSkills")(function* (
  cwd?: string,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const inspection = yield* inspectCursorSkills(cwd, environment);
  if (inspection.failureReason) {
    return yield* new CursorSkillsProbeError({
      reason: inspection.failureReason,
      ...(cwd ? { cwd } : {}),
    });
  }
  return inspection.skills;
});

/** Cursor invokes Agent Skills with `/name`; T3 composers insert `$name`. */
export function hasCursorSkillMention(prompt: string): boolean {
  return HAS_SKILL_MENTION_PATTERN.test(prompt);
}

export function rewriteCursorSkillMentions(
  prompt: string,
  skillNames: ReadonlySet<string>,
): string {
  return prompt.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) =>
    skillNames.has(name) ? `${prefix}/${name}` : match,
  );
}

/** Names invoked as `/name`, the form Cursor uses and `rewriteCursorSkillMentions` produces. */
export function cursorSlashSkillNames(prompt: string): ReadonlySet<string> {
  return new Set(Array.from(prompt.matchAll(SLASH_SKILL_PATTERN), (match) => match[1] ?? ""));
}

/** Cursor hides `disable-model-invocation` skills from the model, so the prompt carries them. */
export function appendCursorInvokedSkills(
  prompt: string,
  skills: ReadonlyArray<{ readonly name: string; readonly contents: string }>,
): string {
  if (skills.length === 0) return prompt;
  const blocks = skills.map(
    (skill) =>
      `<skill name="${skill.name}">\n${skill.contents.replace(FRONTMATTER_PATTERN, "").trim()}\n</skill>`,
  );
  return `${prompt}\n\nThe user invoked these skills. Follow their instructions:\n\n${blocks.join("\n\n")}`;
}
