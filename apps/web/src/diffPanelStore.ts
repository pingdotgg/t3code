import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  trimAsciiWhitespace,
  type ExecutionResourceId,
  type RunId,
  type ScopedThreadRef,
  type ThreadId,
  type ThreadWorkspaceRevision,
  type TurnItemId,
  type WorkspaceExecutionResource,
} from "@t3tools/contracts";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { withNewFilesFolded } from "./lib/diffCollapse";
import { resolveStorage } from "./lib/storage";

export interface ToolCallDiffTarget {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
}

export type DiffPanelSelection =
  | ({ kind: "tool-call" } & ToolCallDiffTarget)
  | { kind: "branch"; baseRef: string | null }
  | { kind: "unstaged" }
  /** Follows the thread's newest turn, falling back to the branch while it has none. */
  | { kind: "latest-turn" }
  | { kind: "commit"; sha: string; baseRef: string | null }
  | {
      kind: "turn";
      turnId: RunId;
      /** From the thread's folder, so a tracked repository's file carries that repository's folder. */
      filePath: string | null;
      revealRequestId: number;
      /** A turn diff section key to narrow to; absent shows every repository. */
      repository?: string;
    };

/** The scope picked last in the panel's menu; threads without their own pick open on it. */
export type DiffPanelDefaultScope = "branch" | "unstaged" | "latest-turn";

const DEFAULT_SELECTIONS: Record<DiffPanelDefaultScope, DiffPanelSelection> = {
  branch: { kind: "branch", baseRef: null },
  unstaged: { kind: "unstaged" },
  "latest-turn": { kind: "latest-turn" },
};

interface DiffPanelStoreState {
  selectedRepositoryByThreadKey: Record<string, ExecutionResourceId>;
  selectRepository: (ref: ScopedThreadRef, resourceId: ExecutionResourceId) => void;
  byThreadKey: Record<string, DiffPanelSelection>;
  defaultScope: DiffPanelDefaultScope;
  branchBaseRefByThreadKey: Record<string, string | null>;
  /** A tracked repository the Git scopes read instead of the thread's folder. */
  gitRepositoryPathByThreadKey: Record<string, string>;
  selectGitScope: (ref: ScopedThreadRef, scope: "branch" | "unstaged") => void;
  selectDefaultScope: (ref: ScopedThreadRef) => void;
  setDefaultScope: (scope: DiffPanelDefaultScope) => void;
  selectBranchBaseRef: (ref: ScopedThreadRef, baseRef: string | null) => void;
  selectToolCall: (ref: ScopedThreadRef, target: ToolCallDiffTarget) => void;
  selectTurn: (ref: ScopedThreadRef, turnId: RunId, filePath?: string) => void;
  selectCommit: (
    ref: ScopedThreadRef,
    sha: string,
    options?: { readonly keepSelectionOnOpen?: boolean; readonly repositoryPath?: string | null },
  ) => void;
  keepSelectionOnOpenThreadKey: string | null;
  consumeKeepSelectionOnOpen: (ref: ScopedThreadRef) => boolean;
  selectTurnRepository: (ref: ScopedThreadRef, turnId: RunId, repository: string | null) => void;
  selectGitRepository: (ref: ScopedThreadRef, repositoryPath: string | null) => void;
  reconcileTurnSelection: (ref: ScopedThreadRef, availableTurnIds: ReadonlyArray<RunId>) => void;
  removeThread: (ref: ScopedThreadRef) => void;
}

function normalizeBaseRef(baseRef: string | null): string | null {
  const normalized = baseRef === null ? null : trimAsciiWhitespace(baseRef);
  return normalized ? normalized : null;
}

function branchBaseRef(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey">,
  threadKey: string,
): string | null {
  const previous = state.byThreadKey[threadKey];
  return previous?.kind === "branch" || previous?.kind === "commit"
    ? previous.baseRef
    : (state.branchBaseRefByThreadKey[threadKey] ?? null);
}

function withGitRepositoryPath(
  byThreadKey: Record<string, string>,
  threadKey: string,
  repositoryPath: string | null,
): Record<string, string> {
  const { [threadKey]: _previous, ...rest } = byThreadKey;
  return repositoryPath === null ? rest : { ...rest, [threadKey]: repositoryPath };
}

function withScope(
  state: Pick<
    DiffPanelStoreState,
    "byThreadKey" | "branchBaseRefByThreadKey" | "selectedRepositoryByThreadKey"
  >,
  ref: ScopedThreadRef,
  scope: DiffPanelDefaultScope,
): Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey"> {
  const threadKey = repositoryDiffKey(
    ref,
    state.selectedRepositoryByThreadKey[scopedThreadKey(ref)],
  );
  const previous = state.byThreadKey[threadKey];
  return {
    byThreadKey: {
      ...state.byThreadKey,
      [threadKey]:
        scope === "branch"
          ? { kind: "branch", baseRef: branchBaseRef(state, threadKey) }
          : { ...DEFAULT_SELECTIONS[scope] },
    },
    branchBaseRefByThreadKey:
      previous?.kind === "branch" || previous?.kind === "commit"
        ? { ...state.branchBaseRefByThreadKey, [threadKey]: previous.baseRef }
        : state.branchBaseRefByThreadKey,
  };
}

export const useDiffPanelStore = create<DiffPanelStoreState>()(
  persist(
    (set, get) => ({
      selectedRepositoryByThreadKey: {},
      selectRepository: (ref, resourceId) =>
        set((state) => ({
          selectedRepositoryByThreadKey: {
            ...state.selectedRepositoryByThreadKey,
            [scopedThreadKey(ref)]: resourceId,
          },
        })),
      byThreadKey: {},
      defaultScope: "branch",
      keepSelectionOnOpenThreadKey: null,
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
      selectGitScope: (ref, scope) => set((state) => withScope(state, ref, scope)),
      selectDefaultScope: (ref) => set((state) => withScope(state, ref, state.defaultScope)),
      setDefaultScope: (defaultScope) => set({ defaultScope }),
      selectBranchBaseRef: (ref, baseRef) =>
        set((state) => {
          const threadKey = repositoryDiffKey(
            ref,
            state.selectedRepositoryByThreadKey[scopedThreadKey(ref)],
          );
          const normalizedBaseRef = normalizeBaseRef(baseRef);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "branch", baseRef: normalizedBaseRef },
            },
            branchBaseRefByThreadKey: {
              ...state.branchBaseRefByThreadKey,
              [threadKey]: normalizedBaseRef,
            },
          };
        }),
      selectToolCall: (ref, target) =>
        set((state) => ({
          byThreadKey: {
            ...state.byThreadKey,
            [repositoryDiffKey(ref, state.selectedRepositoryByThreadKey[scopedThreadKey(ref)])]: {
              kind: "tool-call",
              ...target,
            },
          },
        })),
      selectTurn: (ref, turnId, filePath) =>
        set((state) => {
          const threadKey = repositoryDiffKey(
            ref,
            state.selectedRepositoryByThreadKey[scopedThreadKey(ref)],
          );
          const previous = state.byThreadKey[threadKey];
          // Git reports paths with their edge whitespace; only a blank one means no file.
          const requestedPath = filePath !== undefined && filePath.trim() !== "" ? filePath : null;
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                kind: "turn",
                turnId,
                filePath: requestedPath,
                revealRequestId: previous?.kind === "turn" ? previous.revealRequestId + 1 : 1,
                // A requested file may sit outside the repository the view was narrowed to.
                ...(requestedPath === null &&
                previous?.kind === "turn" &&
                previous.repository !== undefined
                  ? { repository: previous.repository }
                  : {}),
              },
            },
          };
        }),
      selectTurnRepository: (ref, turnId, repository) =>
        set((state) => {
          const threadKey = repositoryDiffKey(
            ref,
            state.selectedRepositoryByThreadKey[scopedThreadKey(ref)],
          );
          const previous = state.byThreadKey[threadKey];
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                kind: "turn",
                turnId,
                filePath: null,
                revealRequestId: previous?.kind === "turn" ? previous.revealRequestId : 0,
                ...(repository === null ? {} : { repository }),
              },
            },
          };
        }),
      selectCommit: (ref, sha, options: Parameters<DiffPanelStoreState["selectCommit"]>[2]) =>
        set((state) => {
          const threadKey = repositoryDiffKey(
            ref,
            state.selectedRepositoryByThreadKey[scopedThreadKey(ref)],
          );
          const { keepSelectionOnOpen = false, repositoryPath } = options ?? {};
          const baseRef = branchBaseRef(state, threadKey);
          return {
            keepSelectionOnOpenThreadKey: keepSelectionOnOpen ? threadKey : null,
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "commit", sha, baseRef },
            },
            branchBaseRefByThreadKey: { ...state.branchBaseRefByThreadKey, [threadKey]: baseRef },
            ...(repositoryPath === undefined
              ? {}
              : {
                  gitRepositoryPathByThreadKey: withGitRepositoryPath(
                    state.gitRepositoryPathByThreadKey,
                    scopedThreadKey(ref),
                    repositoryPath,
                  ),
                }),
          };
        }),
      consumeKeepSelectionOnOpen: (ref) => {
        const state = get();
        if (
          state.keepSelectionOnOpenThreadKey !==
          repositoryDiffKey(ref, state.selectedRepositoryByThreadKey[scopedThreadKey(ref)])
        )
          return false;
        set({ keepSelectionOnOpenThreadKey: null });
        return true;
      },
      selectGitRepository: (ref, repositoryPath) =>
        set((state) => ({
          gitRepositoryPathByThreadKey: withGitRepositoryPath(
            state.gitRepositoryPathByThreadKey,
            scopedThreadKey(ref),
            repositoryPath,
          ),
        })),
      reconcileTurnSelection: (ref, availableTurnIds) => {
        const state = get();
        const threadKey = repositoryDiffKey(
          ref,
          state.selectedRepositoryByThreadKey[scopedThreadKey(ref)],
        );
        const previous = state.byThreadKey[threadKey];
        const latestTurnId = availableTurnIds[0];
        if (
          previous?.kind !== "turn" ||
          latestTurnId === undefined ||
          availableTurnIds.includes(previous.turnId)
        ) {
          return;
        }
        set({
          byThreadKey: {
            ...state.byThreadKey,
            [threadKey]: { ...previous, turnId: latestTurnId },
          },
        });
      },
      removeThread: (ref) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const belongsToThread = (key: string) =>
            key === threadKey || key.startsWith(`${threadKey}:repository:`);
          const { [threadKey]: _removedRepository, ...selectedRepositoryByThreadKey } =
            state.selectedRepositoryByThreadKey;
          return {
            selectedRepositoryByThreadKey,
            gitRepositoryPathByThreadKey: withGitRepositoryPath(
              state.gitRepositoryPathByThreadKey,
              threadKey,
              null,
            ),
            byThreadKey: Object.fromEntries(
              Object.entries(state.byThreadKey).filter(([key]) => !belongsToThread(key)),
            ),
            branchBaseRefByThreadKey: Object.fromEntries(
              Object.entries(state.branchBaseRefByThreadKey).filter(
                ([key]) => !belongsToThread(key),
              ),
            ),
          };
        }),
    }),
    {
      name: "t3code:diff-panel-state:v1",
      version: 2,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        selectedRepositoryByThreadKey: state.selectedRepositoryByThreadKey,
        byThreadKey: state.byThreadKey,
        defaultScope: state.defaultScope,
        branchBaseRefByThreadKey: state.branchBaseRefByThreadKey,
        gitRepositoryPathByThreadKey: state.gitRepositoryPathByThreadKey,
      }),
    },
  ),
);

interface DiffPanelSessionStoreState {
  collapsedFileKeysByScopeKey: Record<string, ReadonlySet<string>>;
  // Every file present at a fold change; a file outside it starts folded as the default says.
  knownFileKeysByScopeKey: Record<string, ReadonlySet<string>>;
  updateCollapsedFileKeys: (
    scopeKey: string,
    fileKeys: ReadonlyArray<string>,
    defaults: ReadonlySet<string>,
    update: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => void;
  // Null follows the diffIgnoreWhitespace setting until the panel toggle is used.
  ignoreWhitespace: boolean | null;
  setIgnoreWhitespace: (ignoreWhitespace: boolean) => void;
}

// Session-only so folds and the whitespace toggle survive right-panel switches without
// changing reload defaults.
export const useDiffPanelSessionStore = create<DiffPanelSessionStoreState>()((set) => ({
  collapsedFileKeysByScopeKey: {},
  knownFileKeysByScopeKey: {},
  updateCollapsedFileKeys: (scopeKey, fileKeys, defaults, update) =>
    set((state) => {
      const current = withNewFilesFolded(
        state.collapsedFileKeysByScopeKey[scopeKey],
        state.knownFileKeysByScopeKey[scopeKey],
        defaults,
      );
      const next = update(current);
      if (next === current) return state;
      const known = state.knownFileKeysByScopeKey[scopeKey] ?? [];
      return {
        collapsedFileKeysByScopeKey: { ...state.collapsedFileKeysByScopeKey, [scopeKey]: next },
        knownFileKeysByScopeKey: {
          ...state.knownFileKeysByScopeKey,
          [scopeKey]: new Set([...known, ...fileKeys]),
        },
      };
    }),
  ignoreWhitespace: null,
  setIgnoreWhitespace: (ignoreWhitespace) => set({ ignoreWhitespace }),
}));

export function selectThreadDiffPanelSelection(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "defaultScope">,
  ref: ScopedThreadRef | null | undefined,
  resourceId?: ExecutionResourceId,
): DiffPanelSelection {
  const fallback = DEFAULT_SELECTIONS[state.defaultScope] ?? DEFAULT_SELECTIONS.branch;
  if (!ref) return fallback;
  return state.byThreadKey[repositoryDiffKey(ref, resourceId)] ?? fallback;
}

export function resolveThreadWorkspaceRepository(
  workspace:
    | Pick<ThreadWorkspaceRevision, "bindings" | "primaryRootId" | "resources">
    | null
    | undefined,
  selectedResourceId: ExecutionResourceId | undefined,
): WorkspaceExecutionResource | undefined {
  if (!workspace) return undefined;
  const primaryResourceId = workspace.bindings.find(
    (binding) => binding.rootId === workspace.primaryRootId,
  )?.resourceId;
  return (
    workspace.resources.find((resource) => resource.id === selectedResourceId) ??
    workspace.resources.find((resource) => resource.id === primaryResourceId)
  );
}

export function resolveWorkspaceRepositoryIdForPath(
  workspace:
    | Pick<ThreadWorkspaceRevision, "bindings" | "primaryRootId" | "resources">
    | null
    | undefined,
  path: string | null | undefined,
): ExecutionResourceId | undefined {
  if (!workspace) return undefined;
  const matched = path
    ? workspace.resources.find(
        (resource) => workspaceRelativeFilePath(path, resource.checkoutRoot) !== null,
      )
    : undefined;
  if (matched) return matched.id;
  return workspace.bindings.find((binding) => binding.rootId === workspace.primaryRootId)
    ?.resourceId;
}

function repositoryDiffKey(ref: ScopedThreadRef, resourceId?: ExecutionResourceId): string {
  return resourceId === undefined
    ? scopedThreadKey(ref)
    : `${scopedThreadKey(ref)}:repository:${resourceId}`;
}

export function selectThreadBranchBaseRef(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey">,
  ref: ScopedThreadRef | null | undefined,
  resourceId?: ExecutionResourceId,
): string | null {
  return ref ? branchBaseRef(state, repositoryDiffKey(ref, resourceId)) : null;
}

export function selectThreadGitRepositoryPath(
  state: Pick<DiffPanelStoreState, "gitRepositoryPathByThreadKey">,
  ref: ScopedThreadRef | null | undefined,
): string | null {
  return ref ? (state.gitRepositoryPathByThreadKey[scopedThreadKey(ref)] ?? null) : null;
}

export function resolveToolCallDiffTarget(
  target: ToolCallDiffTarget,
  items: ReadonlyArray<ThreadStructureVisibleTurnItem>,
): ToolCallDiffTarget {
  const row = items.find(
    (row) => row.sourceThreadId === target.threadId && row.sourceItemId === target.itemId,
  );
  if (row?.item.type !== "file_change") return target;
  const revision = turnItemDetailRevision(row.item);
  return revision === target.revision ? target : { ...target, revision };
}
