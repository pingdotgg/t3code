import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProjectWriteFileError } from "@t3tools/contracts/project";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { createProjectEnvironmentAtoms } from "../state/projectCommands.ts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { createEnvironmentThreadDetailAtoms } from "../state/threadDetail.ts";
import type { createEnvironmentThreadShellAtoms } from "../state/threadShell.ts";
import type { createEnvironmentProjectAtoms } from "../state/projectEntities.ts";
import { canvasRows } from "./canvasRows.ts";
import { copyPaths, duplicablePath, projectRelativePath } from "./canvasCopies.ts";
import { CANVAS_SNAPSHOT_LIMIT } from "@t3tools/shared/previewCanvas";

type DuplicateResult =
  | { readonly _tag: "copied"; readonly path: string }
  | { readonly _tag: "failed"; readonly reason: string };

function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0], m: M): string {
  return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred."));
}

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

/** Another file took this name between the check and the write. */
function nameTaken(result: Parameters<typeof squashAtomCommandFailure>[0]): boolean {
  const error = squashAtomCommandFailure(result);
  return isProjectWriteFileError(error) && error.failure === "file_exists";
}

type FileAccess = {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly projects: Pick<
    ReturnType<typeof createProjectEnvironmentAtoms>,
    "readFile" | "writeFile"
  >;
};

/** Create a sibling copy without overwriting another writer’s file. */
export async function duplicatePageFile(
  input: FileAccess & {
    readonly m: M;
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly path: string;
    /** Copy paths already visible on the canvas; skipped without an extra remote read round-trip. */
    readonly knownPaths?: ReadonlySet<string>;
  },
): Promise<DuplicateResult> {
  const {
    m,
    environmentId,
    workspaceRoot: cwd,
    registry: appAtomRegistry,
    projects: projectEnvironment,
  } = input;
  const relativePath = projectRelativePath(input.path, cwd);
  if (relativePath === null) {
    return { _tag: "failed", reason: m(msg("Only files in this project can be duplicated.")) };
  }
  const read = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({ environmentId, input: { cwd, relativePath } }),
    { label: "Read page to duplicate", reportFailure: false, refresh: true },
  );
  if (read._tag === "Failure") return { _tag: "failed", reason: failureMessage(read, m) };
  if (read.value.readOnly)
    return { _tag: "failed", reason: m(msg("Only files in this project can be duplicated.")) };
  if (read.value.truncated) return { _tag: "failed", reason: m(msg("Too large to copy.")) };
  return writeCopy(input, read.value);
}

async function writeCopy(
  input: Parameters<typeof duplicatePageFile>[0],
  source: { contents: string; byteLength: number },
): Promise<DuplicateResult> {
  const {
    m,
    environmentId,
    workspaceRoot: cwd,
    registry: appAtomRegistry,
    projects: projectEnvironment,
    knownPaths,
  } = input;
  const { contents: text, byteLength } = source;
  const contents =
    byteLength - new TextEncoder().encode(text).length === 3 ? "\uFEFF" + text : text;
  for (const path of copyPaths(input.path)) {
    if (knownPaths?.has(path)) continue;
    const candidate = projectRelativePath(path, cwd);
    if (candidate === null) break;
    const taken = await executeAtomQuery(
      appAtomRegistry,
      projectEnvironment.readFile({
        environmentId,
        input: { cwd, relativePath: candidate, allowMissing: true },
      }),
      { label: "Check a copy's name", reportFailure: false, refresh: true },
    );
    if (taken._tag === "Failure") return { _tag: "failed", reason: failureMessage(taken, m) };
    if (taken.value.exists !== false) continue;
    const written = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.writeFile,
      // Servers predating createOnly must reject missing or different contents, even if
      // another writer wins the race between checking this name and creating the copy.
      {
        environmentId,
        input: { cwd, relativePath: candidate, contents, createOnly: true, ifRevisions: [] },
      },
      { label: "Duplicate page", reportFailure: false },
    );
    if (written._tag === "Failure" && nameTaken(written)) continue;
    return written._tag === "Failure"
      ? { _tag: "failed", reason: failureMessage(written, m) }
      : { _tag: "copied", path };
  }
  return { _tag: "failed", reason: m(msg("Every name for a copy is taken.")) };
}

export interface CanvasFile {
  readonly path: string;
  readonly html: string;
  readonly note: string;
}

export function threadDesigns(
  ref: ScopedThreadRef,
  deps: FileAccess & {
    readonly details: Pick<
      ReturnType<typeof createEnvironmentThreadDetailAtoms>,
      "threadAtom" | "worktreePathAtom"
    >;
    readonly shells: Pick<ReturnType<typeof createEnvironmentThreadShellAtoms>, "threadShellAtom">;
    readonly catalog: Pick<ReturnType<typeof createEnvironmentProjectAtoms>, "projectAtom">;
  },
) {
  const { registry, projects } = deps;
  const thread = registry.get(deps.details.threadAtom(ref));
  if (!thread) return [];
  const { projection } = thread;
  const { environmentId, threadId } = ref;
  const projectId = projection.thread.projectId;
  const worktree =
    registry.get(deps.details.worktreePathAtom(ref)) ??
    registry.get(deps.shells.threadShellAtom(ref))?.worktreePath;
  if (
    !worktree &&
    projection.runs.findLast((run) => run.workspacePreparation !== undefined)?.workspacePreparation
      ?.type === "worktree"
  )
    return [];
  const cwd =
    worktree ?? registry.get(deps.catalog.projectAtom({ environmentId, projectId }))?.workspaceRoot;
  if (!cwd) return [];
  // Read only when the native file picker opens. A WebView message never supplies
  // a filename, authorizes a write or selects a different thread.
  const rows = canvasRows(projection.visibleTurnItems, { threadId, workspaceRoot: cwd });
  const canWrite = registry.get(projects.writeFile.permissionAtom(environmentId));
  return rows
    .slice()
    .reverse()
    .flatMap((row) =>
      row.visuals.flatMap((visual) => {
        const path = duplicablePath(visual, cwd);
        if (!path) return [];
        const title = projectRelativePath(path, cwd);
        if (!title) return [];
        return [
          {
            title,
            canWrite,
            load: async (duplicate: boolean, m: M): Promise<CanvasFile | string> => {
              const result = await executeAtomQuery(
                registry,
                projects.readFile({ environmentId, input: { cwd, relativePath: title } }),
                { label: "Read design", reportFailure: false, refresh: true },
              );
              if (result._tag === "Failure") return failureMessage(result, m);
              if (result.value.readOnly) return m(msg("This file is outside the project."));
              if (result.value.truncated || result.value.contents.length > CANVAS_SNAPSHOT_LIMIT)
                return m(msg("Too large to copy."));
              const file = {
                path: title,
                html: result.value.contents,
                note: row.note?.text.slice(0, 4000) ?? "",
              };
              if (!duplicate) return file;
              const copy = await writeCopy(
                {
                  ...deps,
                  environmentId,
                  workspaceRoot: cwd,
                  path,
                  m,
                },
                result.value,
              );
              if (copy._tag === "failed") return copy.reason;
              return { ...file, path: projectRelativePath(copy.path, cwd) ?? copy.path };
            },
          },
        ];
      }),
    );
}
