// oxlint-disable effecttsgo/node-builtin-import -- Node boundary code with no Effect platform service for it
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  type InstructionFileAgent,
  type InstructionFileCategory,
  type InstructionFileEntry,
  type InstructionFileReadInput,
  type InstructionFileReadResult,
  type InstructionFilesListInput,
  type InstructionFilesListResult,
  type InstructionFileWriteInput,
  type InstructionFileWriteResult,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  ProjectStoreV2,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";

const MAX_READ_BYTES = 1024 * 1024;
const MAX_NESTED_DEPTH = 4;
const MAX_PROJECT_FILES = 80;
const UTF8_BOM = "\uFEFF";

interface GlobalSlotSpec {
  readonly id: string;
  readonly relSegments: ReadonlyArray<string>;
  readonly displayPath: string;
  readonly name: string;
  readonly agent: InstructionFileAgent;
  readonly pinned: boolean;
}

const GLOBAL_SLOTS: ReadonlyArray<GlobalSlotSpec> = [
  {
    id: "global:claude",
    relSegments: [".claude", "CLAUDE.md"],
    displayPath: "~/.claude/CLAUDE.md",
    name: "CLAUDE.md",
    agent: "claude",
    pinned: true,
  },
  {
    id: "global:codex",
    relSegments: [".codex", "AGENTS.md"],
    displayPath: "~/.codex/AGENTS.md",
    name: "AGENTS.md",
    agent: "codex",
    pinned: true,
  },
  {
    id: "global:agents",
    relSegments: [".agents", "AGENTS.md"],
    displayPath: "~/.agents/AGENTS.md",
    name: "AGENTS.md",
    agent: "agents",
    pinned: false,
  },
  {
    id: "global:gemini",
    relSegments: [".gemini", "GEMINI.md"],
    displayPath: "~/.gemini/GEMINI.md",
    name: "GEMINI.md",
    agent: "gemini",
    pinned: false,
  },
  {
    id: "global:opencode",
    relSegments: [".config", "opencode", "AGENTS.md"],
    displayPath: "~/.config/opencode/AGENTS.md",
    name: "AGENTS.md",
    agent: "opencode",
    pinned: false,
  },
];

interface GlobalSkillRootSpec {
  readonly key: "claude" | "codex" | "agents";
  readonly relSegments: ReadonlyArray<string>;
  readonly displayPrefix: string;
  readonly agent: InstructionFileAgent;
}

const GLOBAL_SKILL_ROOTS: ReadonlyArray<GlobalSkillRootSpec> = [
  {
    key: "claude",
    relSegments: [".claude", "skills"],
    displayPrefix: "~/.claude/skills",
    agent: "claude",
  },
  {
    key: "codex",
    relSegments: [".codex", "skills"],
    displayPrefix: "~/.codex/skills",
    agent: "codex",
  },
  {
    key: "agents",
    relSegments: [".agents", "skills"],
    displayPrefix: "~/.agents/skills",
    agent: "agents",
  },
];

interface ProjectRuleSlotSpec {
  readonly relPath: string;
  readonly name: string;
  readonly agent: InstructionFileAgent;
  readonly pinned: boolean;
}

const PROJECT_RULE_SLOTS: ReadonlyArray<ProjectRuleSlotSpec> = [
  { relPath: "CLAUDE.md", name: "CLAUDE.md", agent: "claude", pinned: true },
  { relPath: "AGENTS.md", name: "AGENTS.md", agent: "agents", pinned: true },
  { relPath: "CLAUDE.local.md", name: "CLAUDE.local.md", agent: "claude", pinned: false },
  { relPath: ".claude/CLAUDE.md", name: ".claude/CLAUDE.md", agent: "claude", pinned: false },
  { relPath: "AGENTS.override.md", name: "AGENTS.override.md", agent: "agents", pinned: false },
  { relPath: "GEMINI.md", name: "GEMINI.md", agent: "gemini", pinned: false },
  { relPath: ".cursorrules", name: ".cursorrules", agent: "cursor", pinned: false },
  { relPath: ".windsurfrules", name: ".windsurfrules", agent: "windsurf", pinned: false },
  { relPath: ".clinerules", name: ".clinerules", agent: "cline", pinned: false },
  {
    relPath: ".github/copilot-instructions.md",
    name: "copilot-instructions.md",
    agent: "copilot",
    pinned: false,
  },
];

interface ProjectRuleDirSpec {
  readonly relDir: string;
  readonly agent: InstructionFileAgent;
  readonly extensions: ReadonlyArray<string>;
}

const PROJECT_RULE_DIRS: ReadonlyArray<ProjectRuleDirSpec> = [
  { relDir: ".claude/rules", agent: "claude", extensions: [".md"] },
  { relDir: ".cursor/rules", agent: "cursor", extensions: [".md", ".mdc"] },
  { relDir: ".github/instructions", agent: "copilot", extensions: [".md"] },
  { relDir: ".windsurf/rules", agent: "windsurf", extensions: [".md"] },
];

interface ProjectSkillRootSpec {
  readonly relDir: string;
  readonly agent: InstructionFileAgent;
}

const PROJECT_SKILL_ROOTS: ReadonlyArray<ProjectSkillRootSpec> = [
  { relDir: ".agents/skills", agent: "agents" },
  { relDir: ".claude/skills", agent: "claude" },
  { relDir: "skills", agent: "agents" },
];

const NESTED_RULE_FILENAMES = new Map<string, InstructionFileAgent>([
  ["CLAUDE.md", "claude"],
  ["CLAUDE.local.md", "claude"],
  ["AGENTS.md", "agents"],
  ["AGENTS.override.md", "agents"],
]);

const SKIPPED_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  ".repos",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "vendor",
  "coverage",
  ".idea",
  ".vscode",
]);

function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0") &&
    segment.toLowerCase() !== ".git"
  );
}

function isAllowedProjectInstructionPath(relPosix: string): boolean {
  if (!relPosix || relPosix.startsWith("/") || relPosix.includes("\\") || relPosix.includes("\0")) {
    return false;
  }
  const segments = relPosix.split("/");
  if (segments.some((segment) => !isSafeSegment(segment))) return false;
  if (PROJECT_RULE_SLOTS.some((slot) => slot.relPath === relPosix)) return true;
  const fileName = segments[segments.length - 1] ?? "";
  if (NESTED_RULE_FILENAMES.has(fileName)) return true;
  for (const dir of PROJECT_RULE_DIRS) {
    if (
      relPosix.startsWith(`${dir.relDir}/`) &&
      dir.extensions.some((ext) => fileName.toLowerCase().endsWith(ext))
    ) {
      return true;
    }
  }
  for (const skillRoot of PROJECT_SKILL_ROOTS) {
    const prefix = `${skillRoot.relDir}/`;
    if (relPosix.startsWith(prefix)) {
      const rest = relPosix.slice(prefix.length).split("/");
      if (rest.length === 2 && rest[1] === "SKILL.md") return true;
    }
  }
  return false;
}

interface StatInfo {
  readonly exists: boolean;
  readonly sizeBytes: number | null;
  readonly updatedAt: string | null;
}

async function statFile(filePath: string): Promise<StatInfo> {
  try {
    const stat = await NodeFSP.stat(filePath);
    if (!stat.isFile()) return { exists: false, sizeBytes: null, updatedAt: null };
    return {
      exists: true,
      sizeBytes: Number(stat.size),
      updatedAt: stat.mtime.toISOString(),
    };
  } catch {
    return { exists: false, sizeBytes: null, updatedAt: null };
  }
}

async function startsWithUtf8Bom(filePath: string): Promise<boolean> {
  const handle = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!handle) return false;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(3), 0, 3, 0);
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

function isInsideRealRoot(path: Path.Path, realRoot: string, realTarget: string): boolean {
  const relative = path.relative(realRoot, realTarget);
  return !(relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative));
}

/** Resolves the nearest existing ancestor so creating a new file cannot follow symlinks outside `root`. */
async function resolveTargetInsideRoot(
  path: Path.Path,
  rootDir: string,
  relSegments: ReadonlyArray<string>,
): Promise<string | null> {
  let realRoot: string;
  try {
    realRoot = await NodeFSP.realpath(path.resolve(rootDir));
  } catch {
    return null;
  }
  for (let depth = relSegments.length; depth >= 0; depth--) {
    const candidate = path.join(realRoot, ...relSegments.slice(0, depth));
    try {
      const realAncestor = await NodeFSP.realpath(candidate);
      const resolved = path.join(realAncestor, ...relSegments.slice(depth));
      return isInsideRealRoot(path, realRoot, resolved) ? resolved : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      const exists = await NodeFSP.lstat(candidate).then(
        () => true,
        () => false,
      );
      if (exists) return null;
    }
  }
  return null;
}

async function discoverSkillsInDir(
  path: Path.Path,
  baseDir: string,
  makeEntry: (skillName: string, skillPath: string, info: StatInfo) => InstructionFileEntry,
): Promise<InstructionFileEntry[]> {
  let entries: NodeFS.Dirent[];
  try {
    entries = await NodeFSP.readdir(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: InstructionFileEntry[] = [];
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const dirent of sorted) {
    if (!isSafeSegment(dirent.name) || dirent.name.startsWith(".")) continue;
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
    const skillFile = path.join(baseDir, dirent.name, "SKILL.md");
    const info = await statFile(skillFile);
    if (!info.exists) continue;
    results.push(makeEntry(dirent.name, skillFile, info));
  }
  return results;
}

async function discoverRuleFilesInDir(
  path: Path.Path,
  workspaceRoot: string,
  spec: ProjectRuleDirSpec,
  seen: Set<string>,
): Promise<InstructionFileEntry[]> {
  const results: InstructionFileEntry[] = [];
  const walk = async (relDir: string, depth: number): Promise<void> => {
    if (depth > 3 || results.length >= 40) return;
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(path.join(workspaceRoot, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of sorted) {
      if (!isSafeSegment(dirent.name)) continue;
      const relPosix = `${relDir}/${dirent.name}`;
      if (dirent.isDirectory()) {
        await walk(relPosix, depth + 1);
      } else if (
        dirent.isFile() &&
        spec.extensions.some((ext) => dirent.name.toLowerCase().endsWith(ext)) &&
        !seen.has(relPosix)
      ) {
        const info = await statFile(path.join(workspaceRoot, ...relPosix.split("/")));
        if (!info.exists) continue;
        seen.add(relPosix);
        results.push({
          id: `project:${relPosix}`,
          scope: "project",
          category: "rule",
          agent: spec.agent,
          name: dirent.name,
          displayPath: relPosix,
          exists: true,
          pinned: false,
          sizeBytes: info.sizeBytes,
          updatedAt: info.updatedAt,
        });
      }
    }
  };
  await walk(spec.relDir, 0);
  return results;
}

async function discoverNestedRuleFiles(
  path: Path.Path,
  workspaceRoot: string,
  seen: Set<string>,
  remaining: number,
): Promise<InstructionFileEntry[]> {
  const results: InstructionFileEntry[] = [];
  const walk = async (relParts: ReadonlyArray<string>, depth: number): Promise<void> => {
    if (depth > MAX_NESTED_DEPTH || results.length >= remaining) return;
    const absDir = path.join(workspaceRoot, ...relParts);
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of sorted) {
      if (results.length >= remaining) return;
      if (!isSafeSegment(dirent.name)) continue;
      if (dirent.isDirectory()) {
        if (dirent.name.startsWith(".") || SKIPPED_WALK_DIRS.has(dirent.name)) continue;
        await walk([...relParts, dirent.name], depth + 1);
      } else if (dirent.isFile() && depth > 0) {
        const agent = NESTED_RULE_FILENAMES.get(dirent.name);
        if (!agent) continue;
        const relPosix = [...relParts, dirent.name].join("/");
        if (seen.has(relPosix)) continue;
        const info = await statFile(path.join(absDir, dirent.name));
        if (!info.exists) continue;
        seen.add(relPosix);
        results.push({
          id: `project:${relPosix}`,
          scope: "project",
          category: "rule",
          agent,
          name: relPosix,
          displayPath: relPosix,
          exists: true,
          pinned: false,
          sizeBytes: info.sizeBytes,
          updatedAt: info.updatedAt,
        });
      }
    }
  };
  await walk([], 0);
  return results;
}

export class InstructionFilesService extends Context.Service<
  InstructionFilesService,
  {
    readonly list: (
      input: InstructionFilesListInput,
    ) => Effect.Effect<InstructionFilesListResult, TaskError>;
    readonly read: (
      input: InstructionFileReadInput,
    ) => Effect.Effect<InstructionFileReadResult, TaskError>;
    readonly write: (
      input: InstructionFileWriteInput,
    ) => Effect.Effect<InstructionFileWriteResult, TaskError>;
  }
>()("@t3tools/tasks-server/instructions/InstructionFilesService") {}

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const projectStore = yield* ProjectStoreV2;
  const threads = yield* ThreadManagementService;

  const resolveWorkspace = Effect.fn("InstructionFilesService.resolveWorkspace")(function* (input: {
    readonly projectId?: InstructionFilesListInput["projectId"];
    readonly threadId?: InstructionFilesListInput["threadId"];
  }): Effect.fn.Return<{ readonly workspaceRoot: string | null; readonly isWorktree: boolean }> {
    if (input.threadId !== undefined) {
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell !== null) {
        if (shell.worktreePath !== null) {
          return { workspaceRoot: shell.worktreePath, isWorktree: true };
        }
        const project = yield* projectStore
          .getShell(shell.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(project)) {
          return { workspaceRoot: project.value.workspaceRoot, isWorktree: false };
        }
      }
    }
    if (input.projectId !== undefined) {
      const project = yield* projectStore
        .getShell(input.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(project)) {
        return { workspaceRoot: project.value.workspaceRoot, isWorktree: false };
      }
    }
    return { workspaceRoot: null, isWorktree: false };
  });

  const resolveFileId = Effect.fn("InstructionFilesService.resolveFileId")(function* (input: {
    readonly id: string;
    readonly projectId?: InstructionFileReadInput["projectId"];
    readonly threadId?: InstructionFileReadInput["threadId"];
  }): Effect.fn.Return<string, TaskError> {
    const homeDir = yield* HostProcess.HomeDirectory;

    const globalSlot = GLOBAL_SLOTS.find((slot) => slot.id === input.id);
    if (globalSlot) {
      const resolved = yield* Effect.promise(() =>
        resolveTargetInsideRoot(path, homeDir, globalSlot.relSegments),
      );
      if (resolved === null) {
        return yield* new TaskError({ message: "Could not access this global instruction path." });
      }
      return resolved;
    }

    if (input.id.startsWith("global:skill:")) {
      const rest = input.id.slice("global:skill:".length);
      const slash = rest.indexOf("/");
      if (slash <= 0 || slash === rest.length - 1) {
        return yield* new TaskError({ message: "Invalid global skill instruction id." });
      }
      const rootKey = rest.slice(0, slash);
      const skillName = rest.slice(slash + 1);
      const rootSpec = GLOBAL_SKILL_ROOTS.find((spec) => spec.key === rootKey);
      if (!rootSpec || !isSafeSegment(skillName) || skillName.startsWith(".")) {
        return yield* new TaskError({ message: "Invalid global skill instruction id." });
      }
      const resolved = yield* Effect.promise(() =>
        resolveTargetInsideRoot(path, homeDir, [...rootSpec.relSegments, skillName, "SKILL.md"]),
      );
      if (resolved === null) {
        return yield* new TaskError({ message: "Could not access this global skill file." });
      }
      return resolved;
    }

    if (input.id.startsWith("project:")) {
      const relPosix = input.id.slice("project:".length);
      if (!isAllowedProjectInstructionPath(relPosix)) {
        return yield* new TaskError({ message: "This file is not an allowed instruction file." });
      }
      const { workspaceRoot } = yield* resolveWorkspace(input);
      if (workspaceRoot === null) {
        return yield* new TaskError({ message: "No project workspace is open for this file." });
      }
      const resolved = yield* Effect.promise(() =>
        resolveTargetInsideRoot(path, workspaceRoot, relPosix.split("/")),
      );
      if (resolved === null) {
        return yield* new TaskError({
          message: "Instruction path resolves outside the workspace.",
        });
      }
      return resolved;
    }

    return yield* new TaskError({ message: "Unknown instruction file id." });
  });

  const list: InstructionFilesService["Service"]["list"] = Effect.fn(
    "InstructionFilesService.list",
  )(function* (input) {
    const homeDir = yield* HostProcess.HomeDirectory;
    const { workspaceRoot, isWorktree } = yield* resolveWorkspace(input);

    const files = yield* Effect.tryPromise({
      try: async (): Promise<InstructionFileEntry[]> => {
        const result: InstructionFileEntry[] = [];

        // Global rule files (pinned slots always included so users can see what is set vs missing).
        for (const slot of GLOBAL_SLOTS) {
          const abs = path.join(homeDir, ...slot.relSegments);
          const info = await statFile(abs);
          if (!slot.pinned && !info.exists) continue;
          result.push({
            id: slot.id,
            scope: "global",
            category: "rule",
            agent: slot.agent,
            name: slot.name,
            displayPath: slot.displayPath,
            exists: info.exists,
            pinned: slot.pinned,
            sizeBytes: info.sizeBytes,
            updatedAt: info.updatedAt,
          });
        }

        // Global skills.
        for (const root of GLOBAL_SKILL_ROOTS) {
          const skills = await discoverSkillsInDir(
            path,
            path.join(homeDir, ...root.relSegments),
            (skillName, _skillPath, info) => ({
              id: `global:skill:${root.key}/${skillName}`,
              scope: "global",
              category: "skill" satisfies InstructionFileCategory,
              agent: root.agent,
              name: skillName,
              displayPath: `${root.displayPrefix}/${skillName}/SKILL.md`,
              exists: info.exists,
              pinned: false,
              sizeBytes: info.sizeBytes,
              updatedAt: info.updatedAt,
            }),
          );
          result.push(...skills);
        }

        // Project instruction files and skills.
        if (workspaceRoot !== null) {
          const seen = new Set<string>();
          let projectCount = 0;

          for (const slot of PROJECT_RULE_SLOTS) {
            const abs = path.join(workspaceRoot, ...slot.relPath.split("/"));
            const info = await statFile(abs);
            if (!slot.pinned && !info.exists) continue;
            seen.add(slot.relPath);
            projectCount += 1;
            result.push({
              id: `project:${slot.relPath}`,
              scope: "project",
              category: "rule",
              agent: slot.agent,
              name: slot.name,
              displayPath: slot.relPath,
              exists: info.exists,
              pinned: slot.pinned,
              sizeBytes: info.sizeBytes,
              updatedAt: info.updatedAt,
            });
          }

          for (const dirSpec of PROJECT_RULE_DIRS) {
            if (projectCount >= MAX_PROJECT_FILES) break;
            const discovered = await discoverRuleFilesInDir(path, workspaceRoot, dirSpec, seen);
            const slice = discovered.slice(0, MAX_PROJECT_FILES - projectCount);
            projectCount += slice.length;
            result.push(...slice);
          }

          for (const skillRoot of PROJECT_SKILL_ROOTS) {
            if (projectCount >= MAX_PROJECT_FILES) break;
            const skills = await discoverSkillsInDir(
              path,
              path.join(workspaceRoot, ...skillRoot.relDir.split("/")),
              (skillName, _skillPath, info) => {
                const relPosix = `${skillRoot.relDir}/${skillName}/SKILL.md`;
                return {
                  id: `project:${relPosix}`,
                  scope: "project",
                  category: "skill",
                  agent: skillRoot.agent,
                  name: skillName,
                  displayPath: relPosix,
                  exists: info.exists,
                  pinned: false,
                  sizeBytes: info.sizeBytes,
                  updatedAt: info.updatedAt,
                };
              },
            );
            for (const skill of skills) {
              if (projectCount >= MAX_PROJECT_FILES) break;
              const relPosix = skill.displayPath;
              if (seen.has(relPosix)) continue;
              seen.add(relPosix);
              projectCount += 1;
              result.push(skill);
            }
          }

          if (projectCount < MAX_PROJECT_FILES) {
            const nested = await discoverNestedRuleFiles(
              path,
              workspaceRoot,
              seen,
              MAX_PROJECT_FILES - projectCount,
            );
            result.push(...nested);
          }
        }

        return result;
      },
      catch: (cause) => new TaskError({ message: "Could not scan instruction files.", cause }),
    });

    return { workspaceRoot, isWorktree, files };
  });

  const read: InstructionFilesService["Service"]["read"] = Effect.fn(
    "InstructionFilesService.read",
  )(function* (input) {
    const filePath = yield* resolveFileId(input);
    return yield* Effect.tryPromise({
      try: async (): Promise<InstructionFileReadResult> => {
        let handle: NodeFSP.FileHandle;
        try {
          handle = await NodeFSP.open(
            filePath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return {
              id: input.id,
              exists: false,
              contents: "",
              byteLength: 0,
              truncated: false,
              updatedAt: null,
            };
          }
          throw error;
        }
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) {
            throw new TaskError({ message: "Target instruction path is not a file." });
          }
          const bytesToRead = Math.min(stat.size, MAX_READ_BYTES);
          const buffer = Buffer.alloc(bytesToRead);
          let offset = 0;
          while (offset < bytesToRead) {
            const { bytesRead } = await handle.read(buffer, offset, bytesToRead - offset, offset);
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          const fileBytes = buffer.subarray(0, offset);
          if (fileBytes.includes(0)) {
            throw new TaskError({ message: "Instruction file appears to be binary." });
          }
          const truncated = stat.size > MAX_READ_BYTES;
          const rawContents = new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, {
            stream: truncated,
          });
          const contents = rawContents.startsWith(UTF8_BOM) ? rawContents.slice(1) : rawContents;
          return {
            id: input.id,
            exists: true,
            contents,
            byteLength: Number(stat.size),
            truncated,
            updatedAt: stat.mtime.toISOString(),
          };
        } finally {
          await handle.close();
        }
      },
      catch: (cause) =>
        cause instanceof TaskError
          ? cause
          : new TaskError({ message: "Could not read this instruction file.", cause }),
    });
  });

  const write: InstructionFilesService["Service"]["write"] = Effect.fn(
    "InstructionFilesService.write",
  )(function* (input) {
    const filePath = yield* resolveFileId(input);
    return yield* Effect.tryPromise({
      try: async (): Promise<InstructionFileWriteResult> => {
        const existed = await NodeFSP.lstat(filePath).then(
          (stat) => {
            if (stat.isSymbolicLink()) {
              throw new TaskError({ message: "Refusing to write through a symbolic link." });
            }
            return stat.isFile();
          },
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false;
            throw error;
          },
        );
        const keepsBom =
          existed && !input.contents.startsWith(UTF8_BOM) && (await startsWithUtf8Bom(filePath));
        const contents = keepsBom ? UTF8_BOM + input.contents : input.contents;

        await NodeFSP.mkdir(path.dirname(filePath), { recursive: true });
        await NodeFSP.writeFile(filePath, contents, {
          flag:
            NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_TRUNC |
            (NodeFS.constants.O_NOFOLLOW ?? 0),
        });
        const stat = await NodeFSP.stat(filePath);
        return {
          id: input.id,
          byteLength: Number(stat.size),
          updatedAt: stat.mtime.toISOString(),
        };
      },
      catch: (cause) =>
        cause instanceof TaskError
          ? cause
          : new TaskError({ message: "Could not save this instruction file.", cause }),
    });
  });

  return InstructionFilesService.of({ list, read, write });
});

export const InstructionFilesServiceLive = Layer.effect(InstructionFilesService, make);
