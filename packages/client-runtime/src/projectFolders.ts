import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import type {
  WorkspaceFolderState,
  WorktreeLayoutCommand,
  WorktreeLayoutCommandKind,
} from "@t3tools/contracts/workspaceFolders";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { fileBasename, isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";

import type { createFilesystemEnvironmentAtoms } from "./state/filesystem.ts";
import {
  hasTrailingPathSeparator,
  resolveProjectPathForDispatch,
  suggestedTrackedFolders,
} from "./state/projects.ts";

export const FOLDER_STATE_LABELS: Record<WorkspaceFolderState, string | Msg> = {
  git: msg("Git repository"),
  plain: msg({ context: "a plain folder that is not a Git repository" })`Folder`,
  missing: msg({ context: "folder state: not found on disk" })`Missing`,
};

export const WORKTREE_LAYOUT_COMMAND_TITLES: Record<WorktreeLayoutCommandKind, string> = {
  create: msg("Create command"),
  remove: msg("Remove command"),
};

export const WORKTREE_LAYOUT_COMMAND_LABELS: Record<WorktreeLayoutCommandKind, string> = {
  create: msg("Runs when a worktree thread starts, and when its folder is restored"),
  remove: msg("Runs when a thread's worktree is removed"),
};

/** Relative to the project folder when inside it, absolute otherwise. */
export function trackedFolderDisplayPath(path: string, workspaceRoot: string): string {
  const relative = workspaceRelativeFilePath(path, workspaceRoot);
  return relative === null || relative === "." ? path : relative;
}

/**
 * The folder a typed path adds. A listing resolves `~/` and names the directory exactly; without
 * one, only an absolute path is safe to send.
 */
export function resolveTrackedFolderInput(input: {
  readonly query: string;
  readonly listedDirectoryPath: string | null;
  readonly exactEntryPath: string | null;
  readonly platform: string;
}): ProjectTrackedFolder | null {
  const query = input.query.trim();
  if (query.length === 0) return null;
  const rawPath =
    input.exactEntryPath ??
    (hasTrailingPathSeparator(query) && input.listedDirectoryPath !== null
      ? input.listedDirectoryPath
      : isAbsolutePath(query)
        ? query
        : null);
  if (rawPath === null) return null;
  const path = resolveProjectPathForDispatch(rawPath, null, input.platform);
  // `ProjectTrackedFolder.name` takes at most 128 characters.
  const basename = fileBasename(path).trimStart();
  const name = basename.slice(0, splitsSurrogatePair(basename, 128) ? 127 : 128).trimEnd();
  if (path.length === 0 || name.length === 0) return null;
  return { path, name };
}

interface Checkout {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly workspaceRoot: string;
}

type DiskFolder = ProjectTrackedFolder & { readonly state?: WorkspaceFolderState };

/** What is on disk for each checkout, in the order given. */
export function createProjectDiskAtoms<R, E>(
  filesystem: Pick<
    ReturnType<typeof createFilesystemEnvironmentAtoms<R, E>>,
    "listFolders" | "scanFolders" | "layoutCommands"
  >,
  /** Whether this client may read files there; without it a checkout reads as null. */
  canReadFiles: (get: Atom.AtomContext, environmentId: EnvironmentId) => boolean,
) {
  const perCheckout = <A>(
    label: string,
    read: (get: Atom.AtomContext, checkout: Checkout) => A,
  ): ((checkouts: ReadonlyArray<Checkout>) => Atom.Atom<ReadonlyArray<A | null>>) => {
    const family = Atom.family((key: string) =>
      Atom.make((get) =>
        (JSON.parse(key) as ReadonlyArray<Checkout>).map((checkout) =>
          canReadFiles(get, checkout.environmentId) ? read(get, checkout) : null,
        ),
      ).pipe(Atom.withLabel(`project-disk:${label}`)),
    );
    return (checkouts) =>
      family(
        JSON.stringify(
          checkouts.map(({ environmentId, id, workspaceRoot }) => ({
            environmentId,
            id,
            workspaceRoot,
          })),
        ),
      );
  };
  const folders = ({ environmentId, id }: Pick<Checkout, "environmentId" | "id">) =>
    filesystem.listFolders({ environmentId, input: { projectId: id } });
  const layout = ({ environmentId, id }: Pick<Checkout, "environmentId" | "id">) =>
    filesystem.layoutCommands({ environmentId, input: { projectId: id } });
  return {
    folders,
    layout,
    foldersOf: perCheckout("folders", (get, checkout) => ({
      list: get(folders(checkout)),
      scanned:
        AsyncResult.getOrElse(
          get(
            filesystem.scanFolders({
              environmentId: checkout.environmentId,
              input: { workspaceRoot: checkout.workspaceRoot },
            }),
          ),
          () => null,
        )?.folders ?? [],
    })),
    layoutsOf: perCheckout("layout", (get, checkout) => get(layout(checkout))),
  };
}

export interface ProjectFolderRow<C extends Checkout> {
  readonly key: string;
  readonly name: string;
  /** `suggested` folders are listed in the workspace file and not part of the project yet. */
  readonly kind: "added" | "discovered" | "suggested";
  readonly state: WorkspaceFolderState | null;
  /** The checkouts that have it, each with the path there. */
  readonly copies: ReadonlyArray<{ readonly checkout: C; readonly folder: ProjectTrackedFolder }>;
  readonly everywhere: boolean;
}

/** A project's folders, each once: the same place in several checkouts is one row. */
export function projectFolderRows<C extends Checkout>(
  checkouts: ReadonlyArray<{
    readonly checkout: C;
    readonly folders: ReadonlyArray<DiskFolder>;
    readonly scanned: Parameters<typeof suggestedTrackedFolders>[1];
  }>,
): ReadonlyArray<ProjectFolderRow<C>> {
  const rows = new Map<string, ProjectFolderRow<C>>();
  const add = (checkout: C, folder: DiskFolder, kind: ProjectFolderRow<C>["kind"]) => {
    const key = `${kind}\n${folder.name}\n${trackedFolderDisplayPath(folder.path, checkout.workspaceRoot)}`;
    const row = rows.get(key);
    const copies = [...(row?.copies ?? []), { checkout, folder }];
    rows.set(key, {
      key,
      name: folder.name,
      kind,
      state: row?.state === "missing" ? "missing" : (folder.state ?? null),
      copies,
      everywhere: copies.length === checkouts.length,
    });
  };
  for (const { checkout, folders } of checkouts) {
    for (const folder of folders)
      add(checkout, folder, folder.discovered === true ? "discovered" : "added");
  }
  for (const { checkout, folders, scanned } of checkouts) {
    for (const folder of suggestedTrackedFolders(folders, scanned))
      add(checkout, folder, "suggested");
  }
  return [...rows.values()];
}

export interface LayoutCommandRow<C extends Checkout> {
  readonly key: string;
  readonly kind: WorktreeLayoutCommandKind;
  readonly command: string;
  /** Every checkout that declares it may run it. */
  readonly approved: boolean;
  readonly checkouts: ReadonlyArray<C>;
  readonly everywhere: boolean;
}

/** The worktree commands of a project, each text once over its checkouts. */
export function layoutCommandRows<C extends Checkout>(
  checkouts: ReadonlyArray<{
    readonly checkout: C;
    readonly commands: ReadonlyArray<WorktreeLayoutCommand>;
  }>,
): ReadonlyArray<LayoutCommandRow<C>> {
  const rows = new Map<string, LayoutCommandRow<C>>();
  for (const { checkout, commands } of checkouts) {
    for (const { kind, command, approved } of commands) {
      const key = `${kind}\n${command}`;
      const row = rows.get(key);
      const having = [...(row?.checkouts ?? []), checkout];
      rows.set(key, {
        key,
        kind,
        command,
        approved: approved && row?.approved !== false,
        checkouts: having,
        everywhere: having.length === checkouts.length,
      });
    }
  }
  return [...rows.values()].sort((left, right) => left.kind.localeCompare(right.kind));
}
