// oxlint-disable effecttsgo/node-builtin-import -- Node boundary code with no Effect platform service for it
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodePathLayer from "@effect/platform-node/NodePath";
import { it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, describe, expect } from "vite-plus/test";

import {
  ProjectStoreV2,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { InstructionFilesService, InstructionFilesServiceLive } from "./InstructionFilesService.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

function makeTestEnv(options: {
  readonly homeDir: string;
  readonly projectRoot?: string;
  readonly worktreePath?: string | null;
}) {
  const projectId = ProjectId.make("project-1");
  const threadId = ThreadId.make("thread-1");

  const projectStore = Layer.succeed(ProjectStoreV2, {
    getShell: (id: ProjectId) =>
      Effect.succeed(
        id === projectId && options.projectRoot
          ? Option.some({
              id: projectId,
              workspaceRoot: options.projectRoot,
            } as never)
          : Option.none(),
      ),
  } as unknown as ProjectStoreV2["Service"]);

  const threadManagement = Layer.succeed(ThreadManagementService, {
    getThreadShell: (id: ThreadId) =>
      Effect.succeed(
        id === threadId
          ? ({
              id: threadId,
              projectId,
              worktreePath: options.worktreePath ?? null,
            } as never)
          : null,
      ),
  } as unknown as ThreadManagementService["Service"]);

  const layer = InstructionFilesServiceLive.pipe(
    Layer.provide(Layer.mergeAll(NodePathLayer.layer, projectStore, threadManagement)),
  );

  return {
    projectId,
    threadId,
    provide: <A, E>(effect: Effect.Effect<A, E, InstructionFilesService>) =>
      effect.pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.HomeDirectory, options.homeDir),
      ),
  };
}

describe("InstructionFilesService", () => {
  it.effect(
    "lists pinned universal and project slots even when missing, plus discovered rules and skills",
    () =>
      Effect.gen(function* () {
        const homeDir = yield* Effect.promise(() => makeTempDir("cue-instr-home-"));
        const projectRoot = yield* Effect.promise(() => makeTempDir("cue-instr-proj-"));

        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(homeDir, ".claude", "skills", "deploy"), {
            recursive: true,
          });
          await NodeFSP.writeFile(
            NodePath.join(homeDir, ".claude", "CLAUDE.md"),
            "# Global Claude\n",
          );
          await NodeFSP.writeFile(
            NodePath.join(homeDir, ".claude", "skills", "deploy", "SKILL.md"),
            "---\nname: deploy\n---\nDeploy steps",
          );

          await NodeFSP.mkdir(NodePath.join(projectRoot, ".cursor", "rules"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(projectRoot, ".agents", "skills", "lint"), {
            recursive: true,
          });
          await NodeFSP.mkdir(NodePath.join(projectRoot, "packages", "web"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(projectRoot, "AGENTS.md"), "# Repo Agents\n");
          await NodeFSP.writeFile(
            NodePath.join(projectRoot, ".cursor", "rules", "style.mdc"),
            "---\nglobs: '*.ts'\n---\nUse strict types",
          );
          await NodeFSP.writeFile(
            NodePath.join(projectRoot, ".agents", "skills", "lint", "SKILL.md"),
            "# Lint skill\n",
          );
          await NodeFSP.writeFile(
            NodePath.join(projectRoot, "packages", "web", "CLAUDE.md"),
            "# Web sub-package\n",
          );
          await NodeFSP.writeFile(NodePath.join(projectRoot, "README.md"), "# Readme\n");
        });

        const env = makeTestEnv({ homeDir, projectRoot });
        const result = yield* env.provide(
          Effect.flatMap(InstructionFilesService, (service) =>
            service.list({ projectId: env.projectId }),
          ),
        );

        expect(result.workspaceRoot).toBe(projectRoot);
        expect(result.isWorktree).toBe(false);

        const byId = new Map(result.files.map((entry) => [entry.id, entry]));

        expect(byId.get("global:claude")?.exists).toBe(true);
        expect(byId.get("global:codex")?.exists).toBe(false);
        expect(byId.get("global:codex")?.pinned).toBe(true);
        expect(byId.get("global:skill:claude/deploy")?.category).toBe("skill");

        expect(byId.get("project:CLAUDE.md")?.exists).toBe(false);
        expect(byId.get("project:CLAUDE.md")?.pinned).toBe(true);
        expect(byId.get("project:AGENTS.md")?.exists).toBe(true);

        expect(byId.get("project:.cursor/rules/style.mdc")?.agent).toBe("cursor");
        expect(byId.get("project:.agents/skills/lint/SKILL.md")?.category).toBe("skill");
        expect(byId.get("project:packages/web/CLAUDE.md")?.agent).toBe("claude");

        expect(byId.has("project:README.md")).toBe(false);
      }),
  );

  it.effect("prefers the thread worktreePath over project workspaceRoot", () =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.promise(() => makeTempDir("cue-instr-home-"));
      const projectRoot = yield* Effect.promise(() => makeTempDir("cue-instr-proj-"));
      const worktreeDir = yield* Effect.promise(() => makeTempDir("cue-instr-wt-"));

      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(worktreeDir, "CLAUDE.md"), "# From worktree\n"),
      );

      const env = makeTestEnv({ homeDir, projectRoot, worktreePath: worktreeDir });
      const listed = yield* env.provide(
        Effect.flatMap(InstructionFilesService, (service) =>
          service.list({ projectId: env.projectId, threadId: env.threadId }),
        ),
      );

      expect(listed.workspaceRoot).toBe(worktreeDir);
      expect(listed.isWorktree).toBe(true);
      expect(listed.files.find((entry) => entry.id === "project:CLAUDE.md")?.exists).toBe(true);

      const read = yield* env.provide(
        Effect.flatMap(InstructionFilesService, (service) =>
          service.read({ id: "project:CLAUDE.md", threadId: env.threadId }),
        ),
      );
      expect(read.contents).toBe("# From worktree\n");
    }),
  );

  it.effect("creates missing universal and project instruction files and reads them back", () =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.promise(() => makeTempDir("cue-instr-home-"));
      const projectRoot = yield* Effect.promise(() => makeTempDir("cue-instr-proj-"));
      const env = makeTestEnv({ homeDir, projectRoot });

      const before = yield* env.provide(
        Effect.flatMap(InstructionFilesService, (service) => service.read({ id: "global:claude" })),
      );
      expect(before.exists).toBe(false);
      expect(before.contents).toBe("");

      yield* env.provide(
        Effect.flatMap(InstructionFilesService, (service) =>
          service.write({
            id: "global:claude",
            contents: "# Universal rules\nAlways be concise.\n",
          }),
        ),
      );

      const after = yield* env.provide(
        Effect.flatMap(InstructionFilesService, (service) => service.read({ id: "global:claude" })),
      );
      expect(after.exists).toBe(true);
      expect(after.contents).toBe("# Universal rules\nAlways be concise.\n");

      yield* env.provide(
        Effect.flatMap(InstructionFilesService, (service) =>
          service.write({
            id: "project:CLAUDE.md",
            projectId: env.projectId,
            contents: "# Project rules\n",
          }),
        ),
      );
      const projectFile = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(projectRoot, "CLAUDE.md"), "utf8"),
      );
      expect(projectFile).toBe("# Project rules\n");
    }),
  );

  it.effect("rejects non-allowlisted paths, traversal, and symlink escapes", () =>
    Effect.gen(function* () {
      const homeDir = yield* Effect.promise(() => makeTempDir("cue-instr-home-"));
      const projectRoot = yield* Effect.promise(() => makeTempDir("cue-instr-proj-"));
      const outsideDir = yield* Effect.promise(() => makeTempDir("cue-instr-outside-"));

      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(outsideDir, "secret.md"), "top secret");
        await NodeFSP.symlink(
          NodePath.join(outsideDir, "secret.md"),
          NodePath.join(projectRoot, "CLAUDE.md"),
        );
      });

      const env = makeTestEnv({ homeDir, projectRoot });

      const disallowed = yield* Effect.exit(
        env.provide(
          Effect.flatMap(InstructionFilesService, (service) =>
            service.read({ id: "project:package.json", projectId: env.projectId }),
          ),
        ),
      );
      expect(disallowed._tag).toBe("Failure");

      const traversal = yield* Effect.exit(
        env.provide(
          Effect.flatMap(InstructionFilesService, (service) =>
            service.write({
              id: "project:../CLAUDE.md",
              projectId: env.projectId,
              contents: "nope",
            }),
          ),
        ),
      );
      expect(traversal._tag).toBe("Failure");

      const unknownGlobal = yield* Effect.exit(
        env.provide(
          Effect.flatMap(InstructionFilesService, (service) =>
            service.read({ id: "global:bashrc" }),
          ),
        ),
      );
      expect(unknownGlobal._tag).toBe("Failure");

      const symlinkEscape = yield* Effect.exit(
        env.provide(
          Effect.flatMap(InstructionFilesService, (service) =>
            service.read({ id: "project:CLAUDE.md", projectId: env.projectId }),
          ),
        ),
      );
      expect(symlinkEscape._tag).toBe("Failure");
    }),
  );
});
