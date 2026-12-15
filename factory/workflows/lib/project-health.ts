// Plain Node code: the workflow must be able to install this beside factory-status.ts.
// oxlint-disable effecttsgo/node-builtin-import -- workflow helpers run outside the repo, with Node alone.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { FactoryProject } from "./factory-status.ts";

export const MAX_KNOWN_FINDINGS_BYTES = 64 * 1024;
export const PROJECT_NAMES = /^[a-z0-9][a-z0-9-]{0,39}$/i;

const OPEN_FILE_FLAGS =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;

export type ProjectFiles = {
  readonly guide: { readonly name: "CLAUDE.md"; readonly exists: boolean };
  readonly board: { readonly name: "BOARD.md"; readonly exists: boolean };
  readonly spec: { readonly name: "SPEC.md"; readonly exists: boolean };
};

export type ProjectHealth = {
  readonly knownFindings: number | undefined;
  readonly files: ProjectFiles;
};

const emptyHealth = (): ProjectHealth => ({
  knownFindings: undefined,
  files: {
    guide: { name: "CLAUDE.md", exists: false },
    board: { name: "BOARD.md", exists: false },
    spec: { name: "SPEC.md", exists: false },
  },
});

const realProjectRoot = async (
  home: string,
  project: FactoryProject,
): Promise<string | undefined> => {
  const leaf = project.root ?? project.repo.split("/")[1] ?? project.key;
  if (!PROJECT_NAMES.test(leaf) || /\s/.test(leaf)) return undefined;
  try {
    return await NodeFSP.realpath(NodePath.join(home, "Code", leaf));
  } catch {
    return undefined;
  }
};

const isUnderRoot = (root: string, path: string): boolean => {
  const relative = NodePath.relative(root, path);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
};

const realFileUnderRoot = async (root: string, path: string): Promise<string | undefined> => {
  try {
    const realFile = await NodeFSP.realpath(path);
    return isUnderRoot(root, realFile) ? realFile : undefined;
  } catch {
    return undefined;
  }
};

const regularFileExists = async (root: string, name: string): Promise<boolean> => {
  const path = await realFileUnderRoot(root, NodePath.join(root, name));
  if (path === undefined) return false;
  try {
    const handle = await NodeFSP.open(path, OPEN_FILE_FLAGS);
    try {
      return (await handle.stat()).isFile();
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
};

export const countKnownFindingsForTest = (text: string): number =>
  text.split(/\r?\n/).filter((line) => line.startsWith("- ") || /^\d+\.\s/.test(line)).length;

const readKnownFindingsAtRoot = async (root: string): Promise<number | undefined> => {
  const factoryPath = NodePath.join(root, "factory");
  try {
    const factoryStat = await NodeFSP.lstat(factoryPath);
    if (!factoryStat.isDirectory() || factoryStat.isSymbolicLink()) return undefined;
    const realFactory = await NodeFSP.realpath(factoryPath);
    if (realFactory !== factoryPath) return undefined;
    const path = await realFileUnderRoot(root, NodePath.join(factoryPath, "KNOWN-FINDINGS.md"));
    if (path === undefined || NodePath.dirname(path) !== realFactory) return undefined;
    const handle = await NodeFSP.open(path, OPEN_FILE_FLAGS);
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      const buffer = Buffer.alloc(MAX_KNOWN_FINDINGS_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return countKnownFindingsForTest(buffer.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
};

export const readKnownFindingsCount = async (
  home: string,
  project: FactoryProject,
): Promise<number | undefined> => {
  const root = await realProjectRoot(home, project);
  return root === undefined ? undefined : readKnownFindingsAtRoot(root);
};

export const readProjectHealth = async (
  home: string,
  project: FactoryProject,
): Promise<ProjectHealth> => {
  const root = await realProjectRoot(home, project);
  if (root === undefined) return emptyHealth();
  const [knownFindings, guideExists, boardExists, specExists] = await Promise.all([
    readKnownFindingsAtRoot(root),
    regularFileExists(root, "CLAUDE.md"),
    regularFileExists(root, "BOARD.md"),
    regularFileExists(root, "SPEC.md"),
  ]);
  return {
    knownFindings,
    files: {
      guide: { name: "CLAUDE.md", exists: guideExists },
      board: { name: "BOARD.md", exists: boardExists },
      spec: { name: "SPEC.md", exists: specExists },
    },
  };
};
