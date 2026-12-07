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

/**
 * Imports sessions into `targets`, and with `scanFolders` into a new project for each folder
 * the session scan finds without one, made only when the folder holds a session to import.
 */
export const importSessions = Effect.fn("cli.project.importSessions.run")(function* (input: {
  readonly tools: Pick<ThreadTools, "call">;
  readonly targets: ReadonlyArray<ImportTarget>;
  readonly scanFolders: boolean;
  readonly all: boolean;
  readonly dryRun: boolean;
  readonly log: (line: string) => Effect.Effect<void>;
}) {
  const { tools, log } = input;
  const includeOlder = input.all ? { includeOlder: true } : {};
  const known = new Set(
    input.targets.map((target) => normalizeProjectPathForComparison(target.workspaceRoot)),
  );
  const newFolders = input.scanFolders
    ? (yield* tools.call("t3_project_scan_sessions", {}, AgentSessionScanResult)).candidates.filter(
        (candidate) =>
          candidate.projectId === undefined &&
          !isTemporaryFolder(candidate.path) &&
          !known.has(normalizeProjectPathForComparison(candidate.path)),
      )
    : [];
  const countFolder = (workspaceRoot: string) =>
    tools.call(
      "t3_project_import_sessions",
      { workspaceRoot, dryRun: true, ...includeOlder },
      AgentSessionImportResult,
    );

  if (input.dryRun) {
    let total = 0;
    for (const target of input.targets) {
      const result = yield* tools.call(
        "t3_project_import_sessions",
        { projectId: target.id, dryRun: true, ...includeOlder },
        AgentSessionImportResult,
      );
      total += result.importedCount;
      if (result.importedCount > 0) {
        yield* log(`${result.importedCount}\t${target.title}\t${target.workspaceRoot}`);
      }
    }
    for (const folder of newFolders) {
      const result = yield* countFolder(folder.path);
      total += result.importedCount;
      if (result.importedCount > 0) {
        yield* log(`${result.importedCount}\t${folder.title}\t${folder.path}\tnew`);
      }
    }
    yield* log(`${total} sessions would be imported.`);
    return;
  }

  const importInto = Effect.fnUntraced(function* (target: ImportTarget, isNew: boolean) {
    let imported = 0;
    let skipped = 0;
    // A bulk call reads every older session once and stops early only at its byte budget,
    // so the next call continues there and an empty one confirms none is left. Each call
    // rereads what it skips, so the last call's count is the total, not their sum.
    // The cap stops a batch that keeps importing the same sessions from looping forever.
    for (let batch = 0; batch < MAX_IMPORT_BATCHES; batch++) {
      const result = yield* tools.call(
        "t3_project_import_sessions",
        { projectId: target.id, ...includeOlder },
        AgentSessionImportResult,
      );
      imported += result.importedCount;
      skipped = result.skippedCount;
      if (!input.all || result.importedCount === 0) break;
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
