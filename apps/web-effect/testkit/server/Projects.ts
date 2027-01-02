import { type AgentSessionProjectCandidate } from "@t3tools/contracts/agentSessions";
import { type Project, ProjectMutationError } from "@t3tools/contracts/project";
import { type OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { type WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { getNewProjectPathPreview } from "@t3tools/client-runtime/operations/projects";
import { answer } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";
import { project } from "../fixtures/ServerData.ts";
import type { FakeShell } from "./Shell.ts";

// What the server stamps a project change with, after every fixture project.
const NOW = "2026-11-27T00:00:00.000Z";

const projectOf = (row: OrchestrationProjectShell): Project => ({
  id: row.id,
  title: row.title,
  workspaceRoot: row.workspaceRoot,
  repositoryIdentity: row.repositoryIdentity ?? null,
  defaultModelSelection: row.defaultModelSelection,
  scripts: row.scripts,
  ...(row.pinnedAt === undefined ? {} : { pinnedAt: row.pinnedAt }),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  deletedAt: null,
});

/**
 * The server's projects: a change saves onto the shell's row and streams it, and a delete takes
 * the project and its threads away, refusing when the threads it was confirmed for changed.
 */
export interface ProjectsOptions {
  /** The worktree layout commands a project's t3.json declares, unapproved; none unless set. */
  readonly layoutCommands?: ReadonlyArray<Omit<WorktreeLayoutCommand, "approved">>;
  /** Folders the agents' session history names; none unless set. */
  readonly agentSessions?: ReadonlyArray<Omit<AgentSessionProjectCandidate, "alreadyImported">>;
}

export const install = (ctx: ServerContext, shell: FakeShell, options: ProjectsOptions = {}) => {
  let deletesHeld: Deferred.Deferred<void> | null = null;
  const deletesRefused = new Set<string>();
  const mutations = answer(ctx.host, WS_METHODS.projectsMutate, (mutation) => {
    if (mutation.type === "project.create") {
      const created = project({
        id: mutation.projectId,
        title: mutation.title,
        workspaceRoot: mutation.workspaceRoot,
        createdAt: NOW,
        updatedAt: NOW,
      });
      shell.setProject(created);
      return Effect.succeed(projectOf(created));
    }
    const row = shell.current().projects.find((project) => project.id === mutation.projectId);
    const refuse = (message: string) =>
      Effect.fail(new ProjectMutationError({ commandId: mutation.commandId, message }));
    if (row === undefined) {
      ctx.miss(`${mutation.type} for unknown project ${mutation.projectId}`);
      return refuse("Project not found.");
    }
    switch (mutation.type) {
      case "project.update": {
        const changed: OrchestrationProjectShell = {
          ...row,
          ...(mutation.title === undefined ? {} : { title: mutation.title }),
          ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
          ...(mutation.pinned === undefined ? {} : { pinnedAt: mutation.pinned ? NOW : null }),
          ...(mutation.projectIcon === undefined ? {} : { projectIcon: mutation.projectIcon }),
          updatedAt: NOW,
        };
        shell.setProject(changed);
        return Effect.succeed(projectOf(changed));
      }
      case "project.delete": {
        const threads = [...shell.current().threads, ...shell.current().archivedThreads]
          .filter((thread) => thread.projectId === row.id)
          .map((thread) => thread.id);
        if (deletesRefused.has(row.id)) return refuse("The server is shutting down.");
        const expected = new Set(mutation.expectedThreadIds ?? threads);
        if (threads.some((id) => !expected.has(id))) {
          return refuse("The project gained threads since the delete was confirmed.");
        }
        const removal = Effect.sync(() => {
          shell.removeProject(row.id);
          return projectOf(row);
        });
        return deletesHeld === null
          ? removal
          : Deferred.await(deletesHeld).pipe(Effect.andThen(removal));
      }
    }
  });
  // A folder with no repository and nothing beside it to add.
  answer(ctx.host, WS_METHODS.workspaceScanFolders, ({ workspaceRoot }) => ({
    workspaceRoot,
    isGitRepository: false,
    codeWorkspaceFile: null,
    folders: [],
  }));
  // Approvals are kept by the exact text approved, so a changed command needs approving again.
  const approved = new Map<string, string>();
  const layoutCommands = () =>
    (options.layoutCommands ?? []).map((entry) => ({
      ...entry,
      approved: approved.get(entry.kind) === entry.command,
    }));
  answer(ctx.host, WS_METHODS.workspaceLayoutCommands, () => ({ commands: layoutCommands() }));
  const approvals = answer(ctx.host, WS_METHODS.workspaceApproveLayoutCommands, (input) => {
    for (const { kind, command } of input.approvals) {
      if (command === null) approved.delete(kind);
      else approved.set(kind, command);
    }
    return { commands: layoutCommands() };
  });
  // A folder is already imported once a project opens it.
  const agentSessionScans = answer(ctx.host, WS_METHODS.agentSessionsScan, () => ({
    candidates: (options.agentSessions ?? []).map((candidate) => ({
      ...candidate,
      alreadyImported: shell
        .current()
        .projects.some((project) => project.workspaceRoot === candidate.path),
    })),
    scannedAt: NOW,
  }));
  // An import brings every session the scan counted for the project's folder.
  const agentSessionImports = answer(ctx.host, WS_METHODS.agentSessionsImport, (input) => ({
    importedCount:
      options.agentSessions?.find((candidate) => candidate.path === input.expectedWorkspaceRoot)
        ?.threadCount ?? 0,
    skippedCount: 0,
  }));
  // The scratch project lives at the server's scratch root, made the first time it is asked for.
  const scratchEnsures = answer(ctx.host, WS_METHODS.projectsEnsureScratch, () => {
    const root = ctx.host.serverConfig.scratchWorkspaceRoot;
    const existing = shell.current().projects.find((row) => row.workspaceRoot === root);
    if (existing !== undefined) return { projectId: existing.id };
    const created = project({
      id: `scratch-${ctx.idPrefix}`,
      title: "Scratch",
      workspaceRoot: root ?? "/scratch",
      createdAt: NOW,
      updatedAt: NOW,
    });
    shell.setProject(created);
    return { projectId: created.id };
  });
  // A new project is a folder named for it in the server's new-projects root, with a first commit.
  let created = 0;
  const newProjects = answer(
    ctx.host,
    WS_METHODS.projectsCreateNew,
    ({ name, useProjectsFolder }) => {
      created += 1;
      const { newProjectDestination, newProjectsRoot } = ctx.host.serverConfig;
      // A client that previews the projects folder asks for it; older ones get the T3 root.
      const workspaceRoot = getNewProjectPathPreview(
        (useProjectsFolder === true ? newProjectDestination : undefined) ??
          newProjectsRoot ??
          "/projects",
        name,
      );
      const row = project({
        id: `new-${ctx.idPrefix}-${created}`,
        title: name,
        workspaceRoot,
        createdAt: NOW,
        updatedAt: NOW,
      });
      shell.setProject(row);
      return { projectId: row.id, workspaceRoot };
    },
  );
  return {
    mutations,
    newProjects,
    approvals,
    agentSessionScans,
    agentSessionImports,
    scratchEnsures,
    /** Deletes of this project fail, as a server that goes away mid-removal. */
    refuseDeletes: (projectId: string) => void deletesRefused.add(projectId),
    /** Later deletes are taken at once but done only when the returned effect runs. */
    holdDeletes: () => {
      const gate = Deferred.makeUnsafe<void>();
      deletesHeld = gate;
      return Deferred.succeed(gate, undefined);
    },
  };
};

export type FakeProjects = ReturnType<typeof install>;
