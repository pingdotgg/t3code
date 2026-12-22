import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  type VcsListRefsResult,
  type VcsRef,
  type ProjectId,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import { gitCommandErrorDetail, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ThreadStructureRuntime } from "@t3tools/client-runtime/state/shell";
import * as Schema from "effect/Schema";
import { msg, mSource, type M } from "gt-react";
import { isMainOrMasterBranch, refSearchMatches, sanitizeNewRefName } from "@t3tools/shared/git";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { MessageResolver } from "../i18n/messages";
import { deriveCanInterruptRunningThread } from "../session-logic";
export { deriveLocalBranchNameFromRemoteRef, sanitizeNewRefName } from "@t3tools/shared/git";

export function toBranchActionErrorMessage(error: unknown, m: M): string {
  return (
    gitCommandErrorDetail(error) ?? thrownErrorMessage(error, m) ?? m(msg("An error occurred."))
  );
}

export interface EnvironmentOption {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  label: string;
  isPrimary: boolean;
  pinned?: boolean;
  machine: EnvironmentMachineKind;
}

/** "Add to another machine" stays muted until hovered: easy to find, quieter than the machines. */
export const ADD_TO_MACHINE_LABEL_CLASS =
  "flex min-w-0 items-center gap-1.5 opacity-55 in-data-highlighted:opacity-100 in-data-popup-open:opacity-100";

export const EnvMode = Schema.Literals(["local", "worktree"]);
export type EnvMode = typeof EnvMode.Type;

const GENERIC_LOCAL_ENVIRONMENT_LABELS = new Set(["local", "local environment"]);

function normalizeDisplayLabel(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function resolveEnvironmentOptionLabel(
  input: {
    isPrimary: boolean;
    environmentId: EnvironmentId;
    runtimeLabel?: string | null;
    savedLabel?: string | null;
  },
  resolve: MessageResolver = mSource,
): string {
  const runtimeLabel = normalizeDisplayLabel(input.runtimeLabel);
  const savedLabel = normalizeDisplayLabel(input.savedLabel);

  if (input.isPrimary) {
    const preferredLocalLabel = [runtimeLabel, savedLabel].find((label) => {
      if (!label) return false;
      return !GENERIC_LOCAL_ENVIRONMENT_LABELS.has(label.toLowerCase());
    });
    return preferredLocalLabel ?? resolve(msg("This device"));
  }

  return runtimeLabel ?? savedLabel ?? input.environmentId;
}

export function shouldShowEnvironmentIndicator(input: {
  activeEnvironment: Pick<EnvironmentOption, "isPrimary"> | null;
  canPickEnvironment: boolean;
}): boolean {
  if (input.canPickEnvironment) return true;
  return input.activeEnvironment !== null && !input.activeEnvironment.isPrimary;
}

/** Whether a new thread here may choose between Current checkout and New worktree. */
export function offersWorkspaceModes(input: {
  isScratchProject: boolean;
  isGitRepo: boolean;
  tracksGitRepositories: boolean;
}): boolean {
  // No project never has git, even while its status loads and isGitRepo still assumes it does.
  return !input.isScratchProject && (input.isGitRepo || input.tracksGitRepositories);
}

export function shouldShowComposerContextStrip(input: {
  isDraftHeroState: boolean;
  persistInActiveThreads: boolean;
  hasActiveProject: boolean;
  isGitRepo: boolean;
  showEnvironmentIndicator: boolean;
  inlineDetailsPanelCoversControls?: boolean;
}): boolean {
  // A new thread always shows the strip, since it names the permissions the first send uses.
  // When the inline Thread Details panel is open alongside an active thread and shows every
  // control the strip would show, hide the duplicate strip below the composer.
  return (
    input.hasActiveProject &&
    (input.isDraftHeroState ||
      (!input.inlineDetailsPanelCoversControls &&
        input.persistInActiveThreads &&
        (input.isGitRepo || input.showEnvironmentIndicator)))
  );
}

/**
 * Trailing usage and permissions share the context strip's visibility so the entire bottom strip
 * shows or hides together, while staying omitted when the composer is unmounted or read-only.
 */
export function shouldShowComposerContextTrailing(input: {
  showContextStrip: boolean;
  composerMounted: boolean;
  isReadOnlySideChat: boolean;
}): boolean {
  return input.showContextStrip && input.composerMounted && !input.isReadOnlySideChat;
}

// Hysteresis prevents labels and icons from flapping at the width boundary.
const CONTEXT_STRIP_COMPACT_EXPAND_HYSTERESIS_PX = 16;

export const CONTEXT_STRIP_BRANCH_LABEL_BUDGET_PX = 64;
export const CONTEXT_STRIP_OTHER_LABEL_BUDGET_PX = 72;

export function resolveContextStripLabelDemand(input: {
  readonly textWidth: number;
  readonly maxWidth: number | null;
  readonly kind: "branch" | "other" | "trailing";
}): number {
  const bounded =
    input.maxWidth !== null && Number.isFinite(input.maxWidth)
      ? Math.min(input.textWidth, input.maxWidth)
      : input.textWidth;
  // Trailing controls do not shrink before collapse, so they must reserve their full width.
  if (input.kind === "trailing") return bounded;
  const budget =
    input.kind === "branch"
      ? CONTEXT_STRIP_BRANCH_LABEL_BUDGET_PX
      : CONTEXT_STRIP_OTHER_LABEL_BUDGET_PX;
  return Math.min(bounded, budget);
}

export function resolveContextStripLabelsCompact(input: {
  compact: boolean;
  neededWidth: number;
  availableWidth: number;
}): boolean {
  return input.compact
    ? input.neededWidth > input.availableWidth - CONTEXT_STRIP_COMPACT_EXPAND_HYSTERESIS_PX
    : input.neededWidth > input.availableWidth;
}

export function resolveEnvModeLabel(mode: EnvMode, resolve: MessageResolver = mSource): string {
  return mode === "worktree" ? resolve(msg("New worktree")) : resolve(msg("Current checkout"));
}

export const WORKTREE_SUBMODULES_LABELS: Record<WorktreeSubmodules, string> = {
  recursive: msg("Recursive"),
  "top-level": msg("Top level only"),
  none: msg("Skip"),
};

export function resolveCurrentWorkspaceLabel(
  activeWorktreePath: string | null,
  resolve: MessageResolver = mSource,
): string {
  return activeWorktreePath
    ? resolve(msg("Current worktree"))
    : resolveEnvModeLabel("local", resolve);
}

export function resolveLockedWorkspaceLabel(
  activeWorktreePath: string | null,
  effectiveEnvMode: EnvMode,
  resolve: MessageResolver = mSource,
): string {
  if (activeWorktreePath)
    return activeWorktreePath.split(/[\\/]/).findLast(Boolean) ?? resolve(msg("Worktree"));
  return effectiveEnvMode === "worktree"
    ? resolveEnvModeLabel("worktree", resolve)
    : resolve(msg("Local checkout"));
}

export interface PreviousWorktreeSeed {
  branch: string | null;
  worktreePath: string;
}

export function resolvePreviousWorktreeSeed(input: {
  threads: ReadonlyArray<{
    branch: string | null;
    worktreePath: string | null;
    updatedAt: string;
    archivedAt?: string | null;
  }>;
  currentWorktreePath: string | null;
}): PreviousWorktreeSeed | null {
  let latest: { branch: string | null; worktreePath: string; updatedAt: number } | null = null;
  for (const thread of input.threads) {
    if (
      !thread.worktreePath ||
      thread.worktreePath === input.currentWorktreePath ||
      (thread.archivedAt ?? null) !== null
    ) {
      continue;
    }
    const updatedAt = toSortableTimestamp(thread.updatedAt);
    if (updatedAt === null) {
      continue;
    }
    if (latest === null || updatedAt > latest.updatedAt) {
      latest = {
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        updatedAt,
      };
    }
  }
  return latest === null ? null : { branch: latest.branch, worktreePath: latest.worktreePath };
}

export function resolvePreviousWorktreeLabel(
  seed: PreviousWorktreeSeed,
  resolve: MessageResolver = mSource,
): string {
  return seed.branch
    ? resolve(msg`Previous worktree (${{ branch: seed.branch }})`)
    : resolve(msg("Previous worktree"));
}

export type PreviousWorktreeAvailability = "checking" | "available" | "unavailable";

export interface PreviousWorktreeMetadataView {
  readonly status: "pending" | "success" | "failure";
  readonly kind: "file" | "directory" | "other" | null;
}

/**
 * Reusing a worktree needs its checkout on disk: storage cleanup removes idle worktrees, and a
 * deleted one must not stay selectable. A linked worktree keeps `.git` as a file.
 */
export function resolvePreviousWorktreeAvailability(input: {
  readonly directory: PreviousWorktreeMetadataView;
  readonly gitEntry: PreviousWorktreeMetadataView;
}): PreviousWorktreeAvailability {
  if (input.directory.status === "failure" || input.gitEntry.status === "failure")
    return "unavailable";
  if (input.directory.status !== "success" || input.gitEntry.status !== "success")
    return "checking";
  return input.directory.kind === "directory" &&
    (input.gitEntry.kind === "file" || input.gitEntry.kind === "directory")
    ? "available"
    : "unavailable";
}

export function resolveEffectiveEnvMode(input: {
  activeWorktreePath: string | null;
  hasServerThread: boolean;
  draftThreadEnvMode: EnvMode | undefined;
  preparingWorktree?: boolean;
}): EnvMode {
  const { activeWorktreePath, hasServerThread, draftThreadEnvMode, preparingWorktree } = input;
  if (!hasServerThread) {
    if (activeWorktreePath) {
      return "local";
    }
    return draftThreadEnvMode === "worktree" ? "worktree" : "local";
  }
  return activeWorktreePath || preparingWorktree ? "worktree" : "local";
}

export function resolveDraftEnvModeAfterBranchChange(input: {
  nextWorktreePath: string | null;
  currentWorktreePath: string | null;
  effectiveEnvMode: EnvMode;
}): EnvMode {
  const { nextWorktreePath, currentWorktreePath, effectiveEnvMode } = input;
  if (nextWorktreePath) {
    return "worktree";
  }
  if (effectiveEnvMode === "worktree" && !currentWorktreePath) {
    return "worktree";
  }
  return "local";
}

/** A remote base, or the default base each machine fills in for itself, resolves on any machine,
 * so it keeps Auto balance. Any other branch exists only on this machine and pins it. */
export function resolveEnvironmentSelectionAfterBranchChange(input: {
  automatic: boolean;
  remoteBase: boolean;
  current: "auto" | "manual" | undefined;
}): "auto" | "manual" {
  const { automatic, remoteBase, current } = input;
  return automatic || remoteBase ? (current ?? "auto") : "manual";
}

export function resolveBranchToolbarValue(input: {
  envMode: EnvMode;
  activeWorktreePath: string | null;
  activeThreadBranch: string | null;
  /** `null` when the checkout has a detached HEAD, `undefined` until its status is known. */
  currentGitBranch: string | null | undefined;
  /** Remembered default worktree base for this checkout, shown while live refs resolve. */
  rememberedWorktreeBaseBranch?: string | null | undefined;
}): string | null {
  const {
    envMode,
    activeWorktreePath,
    activeThreadBranch,
    currentGitBranch,
    rememberedWorktreeBaseBranch,
  } = input;
  if (envMode === "worktree" && !activeWorktreePath) {
    return activeThreadBranch ?? rememberedWorktreeBaseBranch ?? currentGitBranch ?? null;
  }
  return currentGitBranch === undefined ? activeThreadBranch : currentGitBranch;
}

export interface RememberedWorktreeBaseBranch {
  readonly branch: string;
  readonly isRemote: boolean;
}

const SESSION_BRANCH_MEMORY_MAX_ENTRIES = 512;
const sessionDefaultWorktreeBase = new Map<string, RememberedWorktreeBaseBranch>();
const sessionCheckoutRefIsRemote = new Map<string, boolean>();

function rememberBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > SESSION_BRANCH_MEMORY_MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
}

function defaultWorktreeBaseKey(
  environmentId: EnvironmentId,
  cwd: string,
  mainBranchOnly: boolean,
): string {
  return JSON.stringify([environmentId, cwd, mainBranchOnly]);
}

function checkoutRefIsRemoteKey(environmentId: EnvironmentId, cwd: string, branch: string): string {
  return JSON.stringify([environmentId, cwd, branch]);
}

export function rememberDefaultWorktreeBase(
  environmentId: EnvironmentId,
  cwd: string,
  mainBranchOnly: boolean,
  base: RememberedWorktreeBaseBranch,
): void {
  rememberBounded(
    sessionDefaultWorktreeBase,
    defaultWorktreeBaseKey(environmentId, cwd, mainBranchOnly),
    base,
  );
  rememberCheckoutRefIsRemote(environmentId, cwd, base.branch, base.isRemote);
}

export function recallDefaultWorktreeBase(
  environmentId: EnvironmentId,
  cwd: string | null,
  mainBranchOnly: boolean,
): RememberedWorktreeBaseBranch | undefined {
  return cwd === null
    ? undefined
    : sessionDefaultWorktreeBase.get(defaultWorktreeBaseKey(environmentId, cwd, mainBranchOnly));
}

export function rememberCheckoutRefIsRemote(
  environmentId: EnvironmentId,
  cwd: string,
  branch: string,
  isRemote: boolean,
): void {
  rememberBounded(
    sessionCheckoutRefIsRemote,
    checkoutRefIsRemoteKey(environmentId, cwd, branch),
    isRemote,
  );
}

export function recallCheckoutRefIsRemote(
  environmentId: EnvironmentId,
  cwd: string | null,
  branch: string | null,
): boolean | undefined {
  return cwd === null || branch === null
    ? undefined
    : sessionCheckoutRefIsRemote.get(checkoutRefIsRemoteKey(environmentId, cwd, branch));
}

export function resetSessionBranchToolbarMemoryForTests(): void {
  sessionDefaultWorktreeBase.clear();
  sessionCheckoutRefIsRemote.clear();
}

export type LocalDefaultWorktreeBaseResolution =
  | { readonly status: "pending" }
  | { readonly status: "resolved"; readonly ref: VcsRef | null }
  | { readonly status: "needs-remote-fallback" };

/**
 * Resolves a new worktree's default base branch from a local-only ref listing when possible,
 * avoiding a full remote-ref scan while the branch picker menu is closed. Falls back to full
 * refs only when a primary remote exists and no local ref matches the default branch.
 */
export function resolveLocalDefaultWorktreeBase(input: {
  readonly data: Pick<VcsListRefsResult, "refs" | "hasPrimaryRemote"> | null;
  readonly mainBranchOnly: boolean;
}): LocalDefaultWorktreeBaseResolution {
  if (input.data === null) return { status: "pending" };
  const candidates = input.mainBranchOnly
    ? input.data.refs.filter((ref) => isMainOrMasterBranch(ref.name))
    : input.data.refs;
  const defaultLocal = candidates.find((ref) => ref.isDefault);
  if (defaultLocal) return { status: "resolved", ref: defaultLocal };
  if (input.data.hasPrimaryRemote) return { status: "needs-remote-fallback" };
  const fallback =
    candidates.find((ref) => ref.current) ??
    (input.mainBranchOnly ? (candidates[0] ?? null) : null);
  return { status: "resolved", ref: fallback };
}

export interface BranchHold {
  readonly branch: string | null;
  readonly environmentId: EnvironmentId;
  /**
   * Each checkout the thread can show before it catches up, with the branch its status reported
   * before the switch. A move from a worktree to the project root lists both.
   */
  readonly checkouts: ReadonlyArray<{ readonly cwd: string; readonly replaces: string | null }>;
}

/**
 * A finished checkout's branch stays on screen until status reports any change, because the status
 * stream and the RPC reply are not ordered and showing status first would flip back to the old branch.
 */
export function isBranchHoldCurrent(
  hold: BranchHold,
  current: {
    readonly canonicalBranch: string | null;
    readonly environmentId: EnvironmentId;
    readonly cwd: string | null;
  },
): boolean {
  return (
    hold.environmentId === current.environmentId &&
    hold.checkouts.some(
      (checkout) => checkout.cwd === current.cwd && checkout.replaces === current.canonicalBranch,
    )
  );
}

/**
 * The base a New worktree thread gets without the user picking one. Only a listed ref qualifies:
 * during a clone the status names an unborn HEAD that no ref backs.
 */
export function resolveDefaultWorktreeBaseBranch(
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault" | "current">>,
): string | null {
  return (refs.find((ref) => ref.isDefault) ?? refs.find((ref) => ref.current))?.name ?? null;
}

export function shouldPreserveWorktreeBaseBranch(input: {
  branch: string | null;
  allowed: boolean;
  lookupPending: boolean;
  lookupHasData: boolean;
}): boolean {
  return Boolean(input.branch && (input.allowed || (input.lookupPending && !input.lookupHasData)));
}

export function resolveBranchTriggerLabel(
  input: {
    activeWorktreePath: string | null;
    effectiveEnvMode: EnvMode;
    resolvedActiveBranch: string | null;
    resolvedActiveBranchIsRemote: boolean | null;
    startFromOrigin: boolean;
  },
  t: UiTranslator = translateUi.bind(null, "en"),
): string {
  const {
    activeWorktreePath,
    effectiveEnvMode,
    resolvedActiveBranch,
    resolvedActiveBranchIsRemote,
    startFromOrigin,
  } = input;
  if (!resolvedActiveBranch) {
    return t("Select ref");
  }
  if (effectiveEnvMode === "worktree" && !activeWorktreePath) {
    // Only the server can determine a local branch's configured remote.
    return startFromOrigin && resolvedActiveBranchIsRemote === false
      ? t("From {branch} (remote)", { branch: resolvedActiveBranch })
      : t("From {branch}", { branch: resolvedActiveBranch });
  }
  return resolvedActiveBranch;
}

export function resolveBranchToolbarPrBranch(input: {
  activeThreadBranch: string | null;
  resolvedActiveBranch: string | null;
}): string | null {
  return input.activeThreadBranch === input.resolvedActiveBranch ? input.activeThreadBranch : null;
}

export function resolveLocalCheckoutBranchMismatch(input: {
  effectiveEnvMode: EnvMode;
  activeWorktreePath: string | null;
  activeThreadBranch: string | null;
  currentGitBranch: string | null;
}): { threadBranch: string; currentBranch: string } | null {
  const { effectiveEnvMode, activeWorktreePath, activeThreadBranch, currentGitBranch } = input;
  if (effectiveEnvMode !== "local" || activeWorktreePath !== null) {
    return null;
  }
  if (!activeThreadBranch || !currentGitBranch || activeThreadBranch === currentGitBranch) {
    return null;
  }
  return { threadBranch: activeThreadBranch, currentBranch: currentGitBranch };
}

/**
 * Keeps a picked ref's worktree claim only when a read in that worktree finds it checked out.
 * `freshRead` is `null` when the read failed.
 */
export function resolveConfirmedSelectedRef(
  listedRef: VcsRef,
  freshRead: { readonly refs: ReadonlyArray<VcsRef> } | null,
): VcsRef {
  const checkedOut =
    freshRead?.refs.some((ref) => ref.name === listedRef.name && !ref.isRemote && ref.current) ??
    false;
  return checkedOut ? listedRef : { ...listedRef, worktreePath: null };
}

export function resolveBranchSelectionTarget(input: {
  activeProjectCwd: string;
  activeProjectCheckoutRoot?: string | undefined;
  activeWorktreePath: string | null;
  refName: Pick<VcsRef, "isDefault" | "worktreePath">;
}): {
  checkoutCwd: string;
  nextWorktreePath: string | null;
  reuseExistingWorktree: boolean;
  staysInActiveCheckout: boolean;
} {
  const { activeProjectCwd, activeWorktreePath, refName } = input;

  if (refName.worktreePath) {
    // Until the project's checkout root loads, a checkout containing the project counts as its own.
    const isProjectCheckout =
      input.activeProjectCheckoutRoot === undefined
        ? workspaceRelativeFilePath(activeProjectCwd, refName.worktreePath) !== null
        : workspaceRelativeFilePath(input.activeProjectCheckoutRoot, refName.worktreePath) === ".";
    const nextWorktreePath = isProjectCheckout ? null : refName.worktreePath;
    return {
      checkoutCwd: refName.worktreePath,
      nextWorktreePath,
      reuseExistingWorktree: true,
      // Listed refs can predate a checkout made outside the picker, so only Git can confirm this one.
      staysInActiveCheckout: nextWorktreePath === activeWorktreePath,
    };
  }

  const nextWorktreePath =
    activeWorktreePath !== null && refName.isDefault ? null : activeWorktreePath;

  return {
    checkoutCwd: nextWorktreePath ?? activeProjectCwd,
    nextWorktreePath,
    reuseExistingWorktree: false,
    staysInActiveCheckout: nextWorktreePath === activeWorktreePath,
  };
}

export function isWorktreeChangeBlocked(input: {
  runtime: ThreadStructureRuntime | null;
  currentWorktreePath: string | null;
  nextWorktreePath: string | null;
}): boolean {
  return (
    input.nextWorktreePath !== input.currentWorktreePath &&
    deriveCanInterruptRunningThread(true, input.runtime)
  );
}

export function shouldIncludeBranchPickerItem(input: {
  itemValue: string;
  normalizedQuery: string;
  createBranchItemValue: string | null;
  checkoutPullRequestItemValue: string | null;
}): boolean {
  const { itemValue, normalizedQuery, createBranchItemValue, checkoutPullRequestItemValue } = input;

  if (normalizedQuery.length === 0) {
    return true;
  }

  if (createBranchItemValue && itemValue === createBranchItemValue) {
    return true;
  }

  if (checkoutPullRequestItemValue && itemValue === checkoutPullRequestItemValue) {
    return true;
  }

  if (refSearchMatches(itemValue, normalizedQuery)) {
    return true;
  }

  const sanitizedQuery = sanitizeNewRefName(normalizedQuery);
  return (
    sanitizedQuery.length > 0 &&
    sanitizedQuery !== normalizedQuery &&
    refSearchMatches(itemValue, sanitizedQuery)
  );
}
