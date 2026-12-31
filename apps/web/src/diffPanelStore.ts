import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  trimAsciiWhitespace,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { withNewFilesFolded } from "./lib/diffCollapse";
import { createTabMergedStorage } from "./lib/storage";
import { randomUUID } from "./lib/utils";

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
      /** Unique per reveal, across browser tabs too; selections saved by older versions hold a number. */
      revealRequestId: number | string;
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
  byThreadKey: Record<string, DiffPanelSelection>;
  defaultScope: DiffPanelDefaultScope;
  branchBaseRefByThreadKey: Record<string, string | null>;
  /** A tracked repository the Git scopes read instead of the thread's folder. */
  gitRepositoryPathByThreadKey: Record<string, string>;
  /** An explicit checkout opens its own changes. Omit it to stay on the current checkout. */
  selectGitScope: (
    ref: ScopedThreadRef,
    scope: "branch" | "unstaged",
    repositoryPath?: string | null,
  ) => void;
  selectDefaultScope: (ref: ScopedThreadRef, repositoryPath?: string | null) => void;
  setDefaultScope: (scope: DiffPanelDefaultScope) => void;
  selectBranchBaseRef: (
    ref: ScopedThreadRef,
    baseRef: string | null,
    repositoryPath?: string | null,
  ) => void;
  selectToolCall: (ref: ScopedThreadRef, target: ToolCallDiffTarget) => void;
  selectTurn: (ref: ScopedThreadRef, turnId: RunId, filePath?: string) => void;
  selectTurnRepository: (ref: ScopedThreadRef, turnId: RunId, repository: string | null) => void;
  /** Records the checkout the commit came from; null is the thread's folder. */
  selectCommit: (ref: ScopedThreadRef, sha: string, repositoryPath: string | null) => void;
  selectGitRepository: (ref: ScopedThreadRef, repositoryPath: string | null) => void;
  reconcileTurnSelection: (ref: ScopedThreadRef, availableTurnIds: ReadonlyArray<RunId>) => void;
  removeThread: (ref: ScopedThreadRef) => void;
  /** Takes the scope along to the machine a thread moved to; its turns and tool calls stay behind. */
  moveThread: (from: ScopedThreadRef, to: ScopedThreadRef) => void;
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
  state: DiffPanelStoreState,
  ref: ScopedThreadRef,
  scope: DiffPanelDefaultScope,
  repositoryPath?: string | null,
) {
  const threadKey = scopedThreadKey(ref);
  const switching =
    repositoryPath !== undefined && repositoryPath !== selectThreadGitRepositoryPath(state, ref);
  const baseRef = switching ? null : branchBaseRef(state, threadKey);
  return {
    byThreadKey: {
      ...state.byThreadKey,
      [threadKey]:
        // A pending commit link uses selection identity to notice even a return to the same scope.
        scope === "branch" ? { kind: "branch" as const, baseRef } : { kind: scope },
    },
    branchBaseRefByThreadKey: { ...state.branchBaseRefByThreadKey, [threadKey]: baseRef },
    gitRepositoryPathByThreadKey: switching
      ? withGitRepositoryPath(state.gitRepositoryPathByThreadKey, threadKey, repositoryPath)
      : state.gitRepositoryPathByThreadKey,
  };
}

const diffPanelStorage = createTabMergedStorage();

/** Saves all of the thread's picks: a commit or base ref means nothing in another repository. */
function setThread(
  ref: ScopedThreadRef,
  update: (state: DiffPanelStoreState) => Partial<DiffPanelStoreState>,
): void {
  diffPanelStorage.claim(scopedThreadKey(ref));
  useDiffPanelStore.setState(update);
}

export const useDiffPanelStore = create<DiffPanelStoreState>()(
  persist(
    (set, get) => ({
      byThreadKey: {},
      defaultScope: "branch",
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
      selectGitScope: (ref, scope, repositoryPath) =>
        setThread(ref, (state) => withScope(state, ref, scope, repositoryPath)),
      selectDefaultScope: (ref, repositoryPath) =>
        setThread(ref, (state) => withScope(state, ref, state.defaultScope, repositoryPath)),
      setDefaultScope: (defaultScope) => {
        diffPanelStorage.claim("defaultScope");
        set({ defaultScope });
      },
      selectBranchBaseRef: (ref, baseRef, repositoryPath) =>
        setThread(ref, (state) => {
          const threadKey = scopedThreadKey(ref);
          const normalizedBaseRef = normalizeBaseRef(baseRef);
          return {
            gitRepositoryPathByThreadKey:
              repositoryPath === undefined
                ? state.gitRepositoryPathByThreadKey
                : withGitRepositoryPath(
                    state.gitRepositoryPathByThreadKey,
                    threadKey,
                    repositoryPath,
                  ),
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
        setThread(ref, (state) => ({
          byThreadKey: {
            ...state.byThreadKey,
            [scopedThreadKey(ref)]: { kind: "tool-call", ...target },
          },
        })),
      selectTurn: (ref, turnId, filePath) =>
        setThread(ref, (state) => {
          const threadKey = scopedThreadKey(ref);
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
                revealRequestId: randomUUID(),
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
        setThread(ref, (state) => {
          const threadKey = scopedThreadKey(ref);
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
      selectCommit: (ref, sha, repositoryPath) =>
        setThread(ref, (state) => {
          const threadKey = scopedThreadKey(ref);
          const baseRef = branchBaseRef(state, threadKey);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "commit", sha, baseRef },
            },
            branchBaseRefByThreadKey: { ...state.branchBaseRefByThreadKey, [threadKey]: baseRef },
            gitRepositoryPathByThreadKey: withGitRepositoryPath(
              state.gitRepositoryPathByThreadKey,
              threadKey,
              repositoryPath,
            ),
          };
        }),
      selectGitRepository: (ref, repositoryPath) =>
        setThread(ref, (state) => ({
          gitRepositoryPathByThreadKey: withGitRepositoryPath(
            state.gitRepositoryPathByThreadKey,
            scopedThreadKey(ref),
            repositoryPath,
          ),
        })),
      reconcileTurnSelection: (ref, availableTurnIds) => {
        const state = get();
        const threadKey = scopedThreadKey(ref);
        const previous = state.byThreadKey[threadKey];
        const latestTurnId = availableTurnIds[0];
        if (previous?.kind !== "turn" || availableTurnIds.includes(previous.turnId)) return;
        if (latestTurnId === undefined) {
          setThread(ref, () => withScope(state, ref, state.defaultScope));
          return;
        }
        setThread(ref, () => ({
          byThreadKey: {
            ...state.byThreadKey,
            [threadKey]: { ...previous, turnId: latestTurnId },
          },
        }));
      },
      moveThread: (from, to) => {
        const fromKey = scopedThreadKey(from);
        const toKey = scopedThreadKey(to);
        set((state) => {
          const selection = state.byThreadKey[fromKey];
          // The path names a checkout on the machine the thread left.
          const inRepository = fromKey in state.gitRepositoryPathByThreadKey;
          if (
            selection === undefined ||
            toKey in state.byThreadKey ||
            selection.kind === "turn" ||
            selection.kind === "tool-call" ||
            (inRepository && selection.kind === "commit")
          ) {
            return state;
          }
          const baseRef = state.branchBaseRefByThreadKey[fromKey];
          return {
            byThreadKey: { ...state.byThreadKey, [toKey]: selection },
            branchBaseRefByThreadKey:
              baseRef === undefined
                ? state.branchBaseRefByThreadKey
                : { ...state.branchBaseRefByThreadKey, [toKey]: baseRef },
          };
        });
        get().removeThread(from);
      },
      removeThread: (ref) =>
        setThread(ref, (state) => {
          const threadKey = scopedThreadKey(ref);
          if (
            !(threadKey in state.byThreadKey) &&
            !(threadKey in state.branchBaseRefByThreadKey) &&
            !(threadKey in state.gitRepositoryPathByThreadKey)
          ) {
            return state;
          }
          const { [threadKey]: _removed, ...byThreadKey } = state.byThreadKey;
          const { [threadKey]: _removedBaseRef, ...branchBaseRefByThreadKey } =
            state.branchBaseRefByThreadKey;
          const { [threadKey]: _removedRepository, ...gitRepositoryPathByThreadKey } =
            state.gitRepositoryPathByThreadKey;
          return { byThreadKey, branchBaseRefByThreadKey, gitRepositoryPathByThreadKey };
        }),
    }),
    {
      name: "t3code:diff-panel-state:v1",
      version: 2,
      storage: diffPanelStorage,
      partialize: (state) => ({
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
  /** The last file reveal each scope finished, so a remounted panel does not repeat it. */
  revealedFileRequestByScopeKey: Record<string, string>;
  rememberRevealedFile: (scopeKey: string, requestKey: string) => void;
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
  revealedFileRequestByScopeKey: {},
  rememberRevealedFile: (scopeKey, requestKey) =>
    set((state) => {
      if (state.revealedFileRequestByScopeKey[scopeKey] === requestKey) return state;
      const { [scopeKey]: _previous, ...others } = state.revealedFileRequestByScopeKey;
      const entries = { ...others, [scopeKey]: requestKey };
      const keys = Object.keys(entries);
      const oldestScopeKey = keys.at(0);
      if (keys.length > 128 && oldestScopeKey !== undefined) {
        delete entries[oldestScopeKey];
      }
      return { revealedFileRequestByScopeKey: entries };
    }),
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
): DiffPanelSelection {
  const fallback = DEFAULT_SELECTIONS[state.defaultScope] ?? DEFAULT_SELECTIONS.branch;
  if (!ref) return fallback;
  return state.byThreadKey[scopedThreadKey(ref)] ?? fallback;
}

export function selectThreadBranchBaseRef(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey">,
  ref: ScopedThreadRef | null | undefined,
): string | null {
  return ref ? branchBaseRef(state, scopedThreadKey(ref)) : null;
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
