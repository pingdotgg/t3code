import type { ServerProviderSkill } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { FRONTMATTER_PATTERN, parseSkillFrontmatter } from "./Drivers/ClaudeSkills.ts";

/** `.agents` first: a repo that keeps both usually links or mirrors `.claude` from it. */
const AGENT_FOLDERS = [".agents", ".claude"] as const;
/** Monorepos keep skills beside a package, such as `apps/mobile/.agents/skills`. */
const MAX_DEPTH = 2;
const MAX_DIRECTORIES = 2_000;

type FoundSkill = Pick<ServerProviderSkill, "name" | "path" | "description">;

/**
 * Skills from every project and from `~/.agents/skills`, for providers that do not load them.
 * Each provider reads its own folders only, so a skill kept in one repo or one agent's folder
 * is otherwise missing everywhere else.
 */
export class SharedSkills extends Context.Service<
  SharedSkills,
  {
    /** The folder's own skills, then personal ones, then other projects'. The first of a name wins. */
    readonly list: (cwd: string) => Effect.Effect<ReadonlyArray<ServerProviderSkill>>;
    readonly invalidate: Effect.Effect<void>;
  }
>()("t3/provider/SharedSkills") {}

/** The provider's own skills keep their name, also when the user turned one off. */
export function addSharedSkills(
  own: ReadonlyArray<ServerProviderSkill>,
  shared: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> {
  const names = new Set(own.map((skill) => skill.name.toLowerCase()));
  const added = shared.filter((skill) => {
    const name = skill.name.toLowerCase();
    if (names.has(name)) return false;
    names.add(name);
    return true;
  });
  return added.length === 0 ? own : [...own, ...added];
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const home = yield* HostProcess.HomeDirectory;

  const readEntries = (directory: string) =>
    fileSystem
      .readDirectoryEntries(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<FileSystem.DirectoryEntry> => []));

  const readSkill = Effect.fn("SharedSkills.readSkill")(function* (directory: string) {
    const skillPath = path.join(directory, "SKILL.md");
    const contents = yield* fileSystem
      .readFileString(skillPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    const header = contents === undefined ? undefined : FRONTMATTER_PATTERN.exec(contents)?.[1];
    if (header === undefined) return [];
    const { parse } = yield* Effect.promise(() => import("yaml"));
    const frontmatter = parseSkillFrontmatter(header, parse);
    if (frontmatter.kind !== "parsed" || frontmatter.userInvocable === false) return [];
    const name = frontmatter.name ?? path.basename(directory);
    const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
    if (mention?.[2] !== name) return [];
    const skill: FoundSkill = {
      name,
      path: skillPath,
      ...(frontmatter.description ? { description: frontmatter.description } : {}),
    };
    return [skill];
  });

  const readSkillsFolder = (directory: string) =>
    readEntries(directory).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          directoryCandidateNames(entries).toSorted(),
          (name) => readSkill(path.join(directory, name)),
          { concurrency: 8 },
        ),
      ),
      Effect.map((skills) => skills.flat()),
    );

  const scan = Effect.fn("SharedSkills.scan")(function* (root: string) {
    const found: Array<FoundSkill> = [];
    let level = [root];
    let visited = 0;
    for (let depth = 0; level.length > 0 && depth <= MAX_DEPTH; depth++) {
      visited += level.length;
      if (visited > MAX_DIRECTORIES) {
        yield* Effect.logWarning("Folder is too large to search for nested skills.", {
          root,
          depth,
          maxDirectories: MAX_DIRECTORIES,
        });
        break;
      }
      const listings = yield* Effect.forEach(
        level,
        (directory) => Effect.map(readEntries(directory), (entries) => ({ directory, entries })),
        { concurrency: 16 },
      );
      for (const { directory, entries } of listings) {
        for (const folder of AGENT_FOLDERS) {
          if (!entries.some((entry) => entry.name === folder)) continue;
          found.push(...(yield* readSkillsFolder(path.join(directory, folder, "skills"))));
        }
      }
      // Personal skills sit directly in the home folder; the rest of it is not a project.
      if (root === home) break;
      // Dot folders hold tool state and vendored repositories, whose skills are not the user's.
      level = listings.flatMap(({ directory, entries }) =>
        entries
          .filter(
            ({ name, type }) =>
              type === "Directory" && !name.startsWith(".") && name !== "node_modules",
          )
          .map(({ name }) => path.join(directory, name)),
      );
    }
    return found;
  });

  const scans = yield* Cache.make({
    capacity: 128,
    timeToLive: Duration.minutes(5),
    lookup: scan,
  });

  return SharedSkills.of({
    list: Effect.fn("SharedSkills.list")(function* (cwd) {
      const shells = yield* projects
        .listShells()
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not list projects for shared skills.", { error }).pipe(
              Effect.as([]),
            ),
          ),
        );
      const sources: ReadonlyArray<{
        readonly root: string;
        readonly scope: string;
        readonly project?: string;
      }> = [
        { root: cwd, scope: "project" },
        { root: home, scope: "user" },
        ...shells.map((shell) => ({
          root: shell.workspaceRoot,
          scope: "project",
          project: shell.title,
        })),
      ];
      const found = yield* Effect.forEach(
        sources,
        ({ root, scope, project }) =>
          Effect.map(Cache.get(scans, root), (skills) =>
            skills.map((skill): ServerProviderSkill => ({
              ...skill,
              scope,
              enabled: true,
              shared: project === undefined ? {} : { project },
            })),
          ),
        { concurrency: 4 },
      );
      return addSharedSkills([], found.flat());
    }),
    invalidate: Cache.invalidateAll(scans),
  });
});

export const layer = Layer.effect(SharedSkills, make).pipe(Layer.provide(ProjectStore.layer));
