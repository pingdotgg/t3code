// @effect-diagnostics nodeBuiltinImport:off -- the temporary directory is the host's.
import * as NodeOS from "node:os";

import { AgentSessionImportResult, AgentSessionScanResult, ProjectId } from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ThreadTools } from "./thread.ts";

const MAX_IMPORT_BATCHES = 500;

// A folder under a temporary directory held a throwaway run (a test, a tool, a scratch clone),
// so it never becomes a project of its own; one the user made a project still imports.
const TEMPORARY_ROOTS = [NodeOS.tmpdir(), "/tmp", "/private/tmp", "/var/tmp"].map(
  (root) => `${root.replace(/\/+$/, "")}/`,
);
const isTemporaryFolder = (folder: string) =>
  TEMPORARY_ROOTS.some((root) => `${folder.replace(/\/+$/, "")}/`.startsWith(root));

const CreatedProject = Schema.Struct({ id: ProjectId });

interface ImportTarget {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

/** One line: the conversation's typed-message count, last active day and opening words. */
const rankedLine = (
  conversation: NonNullable<AgentSessionImportResult["ranked"]>[number],
  workspaceRoot: string,
) => {
  const opening = Array.from(conversation.firstTypedMessage.replace(/\s+/g, " ").trim())
    .slice(0, 60)
    .join("")
    .trimEnd();
  const from =
    normalizeProjectPathForComparison(conversation.folder) ===
    normalizeProjectPathForComparison(workspaceRoot)
      ? ""
      : `\tfrom ${conversation.folder}`;
  return `  ${conversation.typedMessageCount}\t${conversation.lastActiveAt.slice(0, 10)}\t${opening}${from}`;
};

/**
 * Imports sessions into `targets`, and with `scanFolders` the sessions of each folder the
 * session scan finds without a project: a checkout of a target's repository imports into that
 * target, any other folder into a new project, made only when it holds a session to import.
 */
export const importSessions = Effect.fn("cli.project.importSessions.run")(function* (input: {
  readonly tools: Pick<ThreadTools, "call">;
  readonly targets: ReadonlyArray<ImportTarget>;
  readonly scanFolders: boolean;
  readonly all: boolean;
  /** Per project and new folder, only this many conversations, the most important first. */
  readonly top?: number | undefined;
  readonly dryRun: boolean;
  readonly log: (line: string) => Effect.Effect<void>;
}) {
  const { tools, log, top } = input;
  const scope = {
    ...(input.all ? { includeOlder: true } : {}),
    ...(top === undefined ? {} : { top }),
  };
  const known = new Set(
    input.targets.map((target) => normalizeProjectPathForComparison(target.workspaceRoot)),
  );
  const targetsById = new Map(input.targets.map((target) => [target.id, target]));
  const checkoutsByProject = new Map<ProjectId, Array<string>>();
  const newFolders: Array<{ readonly path: string; readonly title: string }> = [];
  if (input.scanFolders) {
    const { candidates } = yield* tools.call(
      "t3_project_scan_sessions",
      {},
      AgentSessionScanResult,
    );
    for (const candidate of candidates) {
      if (
        candidate.projectId !== undefined ||
        isTemporaryFolder(candidate.path) ||
        known.has(normalizeProjectPathForComparison(candidate.path))
      ) {
        continue;
      }
      const owner =
        candidate.repositoryProjectId === undefined
          ? undefined
          : targetsById.get(candidate.repositoryProjectId);
      if (owner === undefined) newFolders.push(candidate);
      else
        checkoutsByProject.set(owner.id, [
          ...(checkoutsByProject.get(owner.id) ?? []),
          candidate.path,
        ]);
    }
  }
  const foldersOf = (target: ImportTarget) => {
    const checkouts = checkoutsByProject.get(target.id) ?? [];
    return checkouts.length === 0 ? {} : { folders: [target.workspaceRoot, ...checkouts] };
  };
  const countProject = (target: ImportTarget, folders: { readonly folders?: Array<string> }) =>
    tools.call(
      "t3_project_import_sessions",
      { projectId: target.id, dryRun: true, ...scope, ...folders },
      AgentSessionImportResult,
    );
  const countFolder = (workspaceRoot: string) =>
    tools.call(
      "t3_project_import_sessions",
      { workspaceRoot, dryRun: true, ...scope },
      AgentSessionImportResult,
    );

  if (input.dryRun) {
    let total = 0;
    for (const target of input.targets) {
      const checkouts = checkoutsByProject.get(target.id) ?? [];
      const own = yield* countProject(target, top === undefined ? {} : foldersOf(target));
      const fromCheckouts =
        top === undefined
          ? yield* Effect.forEach(checkouts, (folder) =>
              Effect.map(countProject(target, { folders: [folder] }), (result) => ({
                folder,
                count: result.importedCount,
              })),
            )
          : [];
      const count =
        own.importedCount + fromCheckouts.reduce((sum, checkout) => sum + checkout.count, 0);
      total += count;
      if (count === 0) continue;
      yield* log(`${own.importedCount}\t${target.title}\t${target.workspaceRoot}`);
      for (const conversation of own.ranked ?? []) {
        yield* log(rankedLine(conversation, target.workspaceRoot));
      }
      for (const checkout of fromCheckouts) {
        if (checkout.count > 0) yield* log(`  ${checkout.count}\tfrom ${checkout.folder}`);
      }
    }
    for (const folder of newFolders) {
      const result = yield* countFolder(folder.path);
      total += result.importedCount;
      if (result.importedCount === 0) continue;
      yield* log(`${result.importedCount}\t${folder.title}\t${folder.path}\tnew`);
      for (const conversation of result.ranked ?? []) {
        yield* log(rankedLine(conversation, folder.path));
      }
    }
    yield* log(`${total} sessions would be imported.`);
    return;
  }

  const importInto = Effect.fnUntraced(function* (target: ImportTarget, isNew: boolean) {
    let imported = 0;
    let skipped = 0;
    // A bulk call stops early only at its byte budget, so the next continues there and an empty
    // one confirms none is left; the cap stops a batch that keeps importing the same sessions.
    // Each call rereads what it skips, so the last count is the total. A `top` call ranks
    // everything in one read, so it is the only one.
    for (let batch = 0; batch < MAX_IMPORT_BATCHES; batch++) {
      const result = yield* tools.call(
        "t3_project_import_sessions",
        { projectId: target.id, ...scope, ...foldersOf(target) },
        AgentSessionImportResult,
      );
      imported += result.importedCount;
      skipped = result.skippedCount;
      if (!input.all || top !== undefined || result.importedCount === 0) break;
    }
    yield* log(
      `Imported ${imported} sessions into ${target.title}${isNew ? " (new project)" : ""}, skipped ${skipped}.`,
    );
  });

  for (const target of input.targets) yield* importInto(target, false);
  for (const folder of newFolders) {
    // A folder of tool and test runs only stays without a project.
    if ((yield* countFolder(folder.path)).importedCount === 0) continue;
    const project = yield* tools.call(
      "t3_project_create",
      { title: folder.title, workspaceRoot: folder.path, createWorkspaceRootIfMissing: false },
      CreatedProject,
    );
    yield* importInto({ id: project.id, title: folder.title, workspaceRoot: folder.path }, true);
  }
});
