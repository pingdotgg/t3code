import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { parseGitfileTarget } from "./worktreeContainer.ts";

export interface OwningProject {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly gitCommonDir: string;
}

const ancestorsUpTo = (path: Path.Path, from: string, top: string) => {
  const found = [from];
  let current = from;
  while (current !== top) {
    const parent = path.dirname(current);
    if (parent === current) break;
    found.push(parent);
    current = parent;
  }
  return found;
};

/** The nearest folder at or above `directory` that holds a `.git`, and that `.git`'s type. */
export const makeFindDotGit = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return Effect.fn("findDotGit")(function* (directory: string) {
    let current = directory;
    while (true) {
      const type = yield* fs.stat(path.join(current, ".git")).pipe(
        Effect.map((info) => info.type),
        Effect.orElseSucceed(() => undefined),
      );
      if (type !== undefined) return { top: current, type };
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  });
});

/** A checkout's shared git folder; a linked worktree's `.git` file leads to its main checkout's. */
export const makeFindGitCommonDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const readText = (file: string) =>
    fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));

  return Effect.fn("findGitCommonDir")(function* (top: string, dotGitType: FileSystem.File.Type) {
    const dotGit = path.join(top, ".git");
    if (dotGitType !== "File") return dotGit;
    const pointer = yield* readText(dotGit);
    const gitDir = pointer === undefined ? undefined : parseGitfileTarget(pointer);
    if (gitDir === undefined) return undefined;
    const resolvedGitDir = path.resolve(top, gitDir);
    const commonDir = yield* readText(path.join(resolvedGitDir, "commondir"));
    return commonDir === undefined
      ? resolvedGitDir
      : path.resolve(resolvedGitDir, commonDir.trim());
  });
});

/**
 * Finds the project whose root holds a directory inside a git checkout. A linked worktree is
 * matched through its main checkout, so a worktree kept outside the project still belongs to it.
 */
export const makeFindOwningProject = Effect.gen(function* () {
  const path = yield* Path.Path;
  const projects = yield* ProjectStoreV2;
  const findDotGit = yield* makeFindDotGit;
  const findCommonDir = yield* makeFindGitCommonDir;

  // Reads files only: git routing calls this inside the git spawner, where spawning git would recurse.
  return Effect.fn("findOwningProject")(function* (
    directory: string,
  ): Effect.fn.Return<OwningProject | undefined> {
    const dotGit = yield* findDotGit(directory);
    if (dotGit === undefined) return undefined;
    const gitCommonDir = yield* findCommonDir(dotGit.top, dotGit.type);
    if (gitCommonDir === undefined) return undefined;
    const mainRoot =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : undefined;
    const candidates = ancestorsUpTo(path, directory, dotGit.top);
    if (mainRoot !== undefined && mainRoot !== dotGit.top) {
      const inMain = path.join(mainRoot, path.relative(dotGit.top, directory));
      for (const candidate of ancestorsUpTo(path, inMain, mainRoot)) {
        if (!candidates.includes(candidate)) candidates.push(candidate);
      }
    }
    const rows = yield* projects
      .list({ workspaceRoots: candidates })
      .pipe(Effect.orElseSucceed(() => []));
    for (const candidate of candidates) {
      const row = rows.find((entry) => entry.workspaceRoot === candidate);
      if (row !== undefined) {
        return { projectId: row.projectId, workspaceRoot: row.workspaceRoot, gitCommonDir };
      }
    }
    return undefined;
  });
});
