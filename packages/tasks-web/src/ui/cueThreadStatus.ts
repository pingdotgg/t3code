import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  formatSubagentDisplayTitle,
  subagentCardDetail,
} from "@t3tools/client-runtime/state/subagent-display";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export const CUE_USER_DISPLAY_NAME_STORAGE_KEY = "cue:user-display-name";

const CUE_USER_DISPLAY_NAME_EVENT = "cue:user-display-name-change";
const MAX_USER_DISPLAY_NAME_LENGTH = 32;
const MAX_NEEDS_YOU_THREADS = 24;
const MAX_WORKING_THREADS = 24;
const MAX_ORPHAN_SUBAGENTS = 24;

export type NeedsYouKind = "approval" | "user_input" | "guest_request" | "plan_ready" | "error";

export interface NeedsYouThreadEntry {
  readonly key: string;
  readonly kind: NeedsYouKind;
  readonly shell: EnvironmentThreadShell;
  readonly rank: number;
  readonly requestId: string | null;
  readonly snippet: string | null;
}

export interface WorkingSubagentItem {
  readonly key: string;
  readonly id: ThreadId | null;
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly title: string;
  readonly detail: string | null;
  readonly tone: "working" | "waiting";
}

export type WorkingThreadStatus = "thinking" | "queued" | "working" | "waiting";

export interface WorkingThreadEntry {
  readonly key: string;
  readonly shell: EnvironmentThreadShell;
  readonly status: WorkingThreadStatus;
  readonly tone: "working" | "waiting";
  readonly startedAt: string | null;
  readonly checkoutLabel: string | null;
  readonly checkoutIsLocal: boolean;
  readonly waitingForTitle: string | null;
  readonly detail: string | null;
  readonly subagents: ReadonlyArray<WorkingSubagentItem>;
  readonly subagentCount: number;
}

export interface RightSidebarActivity {
  readonly needsYou: ReadonlyArray<NeedsYouThreadEntry>;
  readonly working: ReadonlyArray<WorkingThreadEntry>;
  readonly orphanSubagents: ReadonlyArray<WorkingSubagentItem>;
  readonly workingThreadKeys: ReadonlySet<string>;
}

export function sanitizeUserDisplayName(raw: string): string | null {
  const collapsed = raw.trim().replaceAll(/\s+/g, " ");
  if (!collapsed) return null;
  const capped = collapsed.slice(0, MAX_USER_DISPLAY_NAME_LENGTH).trim();
  return capped.length > 0 ? capped : null;
}

export function readSavedUserDisplayName(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CUE_USER_DISPLAY_NAME_STORAGE_KEY);
    if (raw === null) return null;
    return sanitizeUserDisplayName(raw) ?? "";
  } catch {
    return null;
  }
}

export function writeSavedUserDisplayName(name: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (name === null) {
      window.localStorage.removeItem(CUE_USER_DISPLAY_NAME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        CUE_USER_DISPLAY_NAME_STORAGE_KEY,
        sanitizeUserDisplayName(name) ?? "",
      );
    }
  } catch {
    // Ignore storage quota or private-browsing failures.
  }
  try {
    window.dispatchEvent(new Event(CUE_USER_DISPLAY_NAME_EVENT));
  } catch {
    // Ignore environments without Event dispatch support.
  }
}

export function subscribeUserDisplayName(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === CUE_USER_DISPLAY_NAME_STORAGE_KEY) {
      listener();
    }
  };
  window.addEventListener(CUE_USER_DISPLAY_NAME_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CUE_USER_DISPLAY_NAME_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

const GENERIC_USERNAMES = new Set([
  "root",
  "admin",
  "administrator",
  "user",
  "ubuntu",
  "debian",
  "runner",
  "ec2-user",
  "developer",
  "vscode",
  "node",
  "codespace",
  "workspace",
  "guest",
  "default",
]);

export function inferUserFirstName(paths: ReadonlyArray<string | null | undefined>): string | null {
  for (const raw of paths) {
    if (!raw) continue;
    const match = /^\/(?:Users|home)\/([^/]+)/i.exec(raw.trim());
    const segment = match?.[1]?.trim();
    if (!segment) continue;
    const lower = segment.toLowerCase();
    if (GENERIC_USERNAMES.has(lower)) continue;
    const cleaned = segment.split(/[._\-\s]+/)[0];
    if (!cleaned || cleaned.length < 2 || !/^[a-zA-Z]+$/.test(cleaned)) continue;
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
  }
  return null;
}

export type SidebarGreetingPeriod = "welcome_back" | "morning" | "afternoon" | "evening";

export function resolveSidebarGreetingPeriod(
  hour: number,
  returningFromIdle = false,
): SidebarGreetingPeriod {
  if (returningFromIdle) return "welcome_back";
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 17) return "afternoon";
  return "evening";
}

export function formatSidebarGreeting(
  hour: number,
  firstName: string | null,
  returningFromIdle = false,
): string {
  switch (resolveSidebarGreetingPeriod(hour, returningFromIdle)) {
    case "welcome_back":
      return firstName ? `Welcome back, ${firstName}.` : "Welcome back.";
    case "morning":
      return firstName ? `Morning, ${firstName}.` : "Good morning.";
    case "afternoon":
      return firstName ? `Afternoon, ${firstName}.` : "Good afternoon.";
    case "evening":
      return firstName ? `Evening, ${firstName}.` : "Good evening.";
  }
}

export function isBotThreadId(id: string): boolean {
  return id.startsWith("bot-chat:") || id.startsWith("bot-chat-");
}

export function isSubagentThread(
  shell: Pick<EnvironmentThreadShell, "lineage" | "delegatedFrom">,
): boolean {
  return shell.lineage.relationshipToParent === "subagent" || shell.delegatedFrom !== null;
}

export function checkoutKey(
  shell: Pick<EnvironmentThreadShell, "environmentId" | "worktreePath" | "projectId">,
): string {
  return `${shell.environmentId}\0${shell.worktreePath ?? shell.projectId}`;
}

export function extractLatestSnippet(shell: EnvironmentThreadShell, maxLength = 96): string | null {
  const raw =
    shell.runtime?.lastError ??
    shell.source.lastError ??
    shell.source.latestVisibleMessage?.text ??
    null;
  if (!raw) return null;
  const collapsed = raw
    .replaceAll(/```[\s\S]*?```/g, " ")
    .replaceAll(/[#*_`>[\]]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!collapsed) return null;
  return collapsed.length > maxLength
    ? `${collapsed.slice(0, maxLength - 1).trimEnd()}…`
    : collapsed;
}

function collapseLine(raw: string | null | undefined, maxLength = 68): string | null {
  if (!raw) return null;
  const firstNonEmpty = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstNonEmpty) return null;
  const collapsed = firstNonEmpty.replaceAll(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > maxLength
    ? `${collapsed.slice(0, maxLength - 1).trimEnd()}…`
    : collapsed;
}

function basenameOfPath(raw: string): string {
  const normalized = raw.replaceAll("\\", "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function isActiveRunStatus(status: string | null | undefined): boolean {
  return (
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "queued" ||
    status === "waiting"
  );
}

function isCheckoutRunningStatus(status: string | null | undefined): boolean {
  return status === "running" || status === "waiting";
}

function isSettledShell(
  shell: Pick<EnvironmentThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return shell.settledOverride === "settled" || shell.settledAt !== null;
}

function cleanSubagentDetail(
  candidate: string | null | undefined,
  shellTitle: string,
  displayTitle: string,
): string | null {
  const cleaned = subagentCardDetail(candidate);
  if (!cleaned) return null;
  const normalized = cleaned.trim().toLowerCase();
  const normalizedDisplay = formatSubagentDisplayTitle(cleaned).trim().toLowerCase();
  if (
    normalized === shellTitle.trim().toLowerCase() ||
    normalized === displayTitle.trim().toLowerCase() ||
    normalizedDisplay === displayTitle.trim().toLowerCase()
  ) {
    return null;
  }
  return collapseLine(cleaned, 64);
}

function extractShellWorkingDetail(shell: EnvironmentThreadShell): string | null {
  if (shell.latestRun?.providerStartingLabel?.trim()) {
    return collapseLine(shell.latestRun.providerStartingLabel, 68);
  }
  const pendingTask = shell.pendingBackgroundTasks.find((task) => task.description?.trim());
  if (pendingTask?.description) {
    return collapseLine(pendingTask.description, 68);
  }
  if (shell.goal?.lastCheck?.trim()) {
    return collapseLine(shell.goal.lastCheck, 68);
  }
  if (shell.goal?.objective?.trim()) {
    return collapseLine(shell.goal.objective, 68);
  }
  return null;
}

function resolveWorkingStatus(shell: EnvironmentThreadShell): {
  readonly status: WorkingThreadStatus;
  readonly tone: "working" | "waiting";
} {
  const rawStatus = shell.source.activityRunStatus ?? shell.runtime?.status ?? null;
  if (rawStatus === "queued") return { status: "queued", tone: "working" };
  if (rawStatus === "preparing" || rawStatus === "starting") {
    return { status: "thinking", tone: "working" };
  }
  if (
    shell.blockedOnThreadWait === true ||
    rawStatus === "waiting" ||
    shell.runtime?.status === "idle" ||
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks)
  ) {
    return { status: "waiting", tone: "waiting" };
  }
  return { status: "working", tone: "working" };
}

function isUnseenFailure(shell: EnvironmentThreadShell): boolean {
  if (hasUnseenRunFailure(shell)) return true;
  // Runtime failure before any run record existed still needs inspection.
  return shell.runtime?.status === "failed" && shell.latestRun === null;
}

/**
 * Derives the focused right-sidebar activity (Needs you and Working) directly from
 * quiet thread shells in a single linear pass — no full history projections, no per-row
 * turn-item scans, and no right-side Recent bucket (completed threads return to the left).
 */
export function deriveRightSidebarActivity(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  nowIso?: string,
): RightSidebarActivity {
  const needsYou: NeedsYouThreadEntry[] = [];
  const workingShells: Array<{
    readonly key: string;
    readonly shell: EnvironmentThreadShell;
  }> = [];
  const subagentShells: EnvironmentThreadShell[] = [];
  const checkoutOwners = new Map<string, EnvironmentThreadShell>();
  const workingThreadKeys = new Set<string>();
  const workingParentByKey = new Map<string, EnvironmentThreadShell>();

  let cachedNowIso = nowIso;
  const resolveNowIso = () => {
    cachedNowIso ??= new Date().toISOString();
    return cachedNowIso;
  };

  for (const shell of shells) {
    if (
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      shell.sidebarHidden === true ||
      isBotThreadId(shell.id)
    ) {
      continue;
    }

    if (isSubagentThread(shell)) {
      subagentShells.push(shell);
      continue;
    }

    const key = `${shell.environmentId}:${shell.id}`;
    const hasApproval = shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval";
    const hasInput = shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input";
    const hasGuestRequest = (shell.pendingGuestMessageCount ?? 0) > 0;
    const isWorking =
      isThreadWorking(shell) || backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks);

    // Snoozed threads stay quiet unless they raise their hand (handled inside effectiveSnoozed).
    if (shell.snoozedUntil !== null && effectiveSnoozed(shell, { now: resolveNowIso() })) {
      continue;
    }

    if (hasApproval) {
      const directReq = shell.source.pendingRuntimeRequest;
      const requestId =
        directReq && directReq.kind !== "user_input" && directReq.kind !== "auth_refresh"
          ? directReq.id
          : null;
      needsYou.push({
        key: `thread:${key}`,
        kind: "approval",
        shell,
        rank: 0,
        requestId,
        snippet: extractLatestSnippet(shell),
      });
      continue;
    }

    if (hasInput) {
      needsYou.push({
        key: `thread:${key}`,
        kind: "user_input",
        shell,
        rank: 1,
        requestId: null,
        snippet: extractLatestSnippet(shell),
      });
      continue;
    }

    if (hasGuestRequest) {
      needsYou.push({
        key: `thread:${key}`,
        kind: "guest_request",
        shell,
        rank: 2,
        requestId: null,
        snippet: extractLatestSnippet(shell),
      });
      continue;
    }

    if (isWorking) {
      workingShells.push({ key, shell });
      workingThreadKeys.add(key);
      workingParentByKey.set(key, shell);
      if (isCheckoutRunningStatus(shell.source.activityRunStatus ?? shell.runtime?.status)) {
        const cKey = checkoutKey(shell);
        if (!checkoutOwners.has(cKey)) {
          checkoutOwners.set(cKey, shell);
        }
      }
      continue;
    }

    if (isSettledShell(shell)) continue;

    if (shell.hasActionableProposedPlan) {
      needsYou.push({
        key: `thread:${key}`,
        kind: "plan_ready",
        shell,
        rank: 3,
        requestId: null,
        snippet: extractLatestSnippet(shell),
      });
      continue;
    }

    if (isUnseenFailure(shell)) {
      needsYou.push({
        key: `thread:${key}`,
        kind: "error",
        shell,
        rank: 4,
        requestId: null,
        snippet: extractLatestSnippet(shell),
      });
    }
  }

  // Index active subagents against their working parent using shells + parent pendingBackgroundTasks.
  const subagentsByParent = new Map<string, WorkingSubagentItem[]>();
  const seenSubagentKeys = new Set<string>();
  const orphanSubagents: WorkingSubagentItem[] = [];

  for (const child of subagentShells) {
    const parentId = child.lineage.parentThreadId;
    const parentKey = parentId ? `${child.environmentId}:${parentId}` : null;
    const parentShell = parentKey ? (workingParentByKey.get(parentKey) ?? null) : null;
    const matchingPendingTask = parentShell?.pendingBackgroundTasks.find(
      (task) => task.kind === "subagent" && task.childThreadId === child.id,
    );
    const childStatus = child.source.activityRunStatus ?? child.runtime?.status ?? null;
    const active =
      isActiveRunStatus(childStatus) ||
      backgroundWorkHoldsCompletion(child.pendingBackgroundTasks) ||
      matchingPendingTask !== undefined;
    if (!active) continue;

    const childKey = `${child.environmentId}:${child.id}`;
    seenSubagentKeys.add(childKey);
    const displayTitle = formatSubagentDisplayTitle(child.title);
    const detail = cleanSubagentDetail(matchingPendingTask?.description, child.title, displayTitle);
    const item: WorkingSubagentItem = {
      key: childKey,
      id: child.id,
      environmentId: child.environmentId,
      providerInstanceId:
        child.runtime?.providerInstanceId ??
        child.modelSelection.instanceId ??
        child.providerInstanceId ??
        null,
      title: displayTitle,
      detail,
      tone: childStatus === "waiting" ? "waiting" : "working",
    };

    if (parentKey && workingThreadKeys.has(parentKey)) {
      const list = subagentsByParent.get(parentKey) ?? [];
      list.push(item);
      subagentsByParent.set(parentKey, list);
    } else if (orphanSubagents.length < MAX_ORPHAN_SUBAGENTS) {
      orphanSubagents.push(item);
    }
  }

  // Include pending subagent tasks declared on a working parent before a child shell arrives.
  for (const [parentKey, parentShell] of workingParentByKey) {
    for (const task of parentShell.pendingBackgroundTasks) {
      if (task.kind !== "subagent") continue;
      const itemKey = task.childThreadId
        ? `${parentShell.environmentId}:${task.childThreadId}`
        : `${parentShell.environmentId}:bg:${parentShell.id}:${task.taskId}`;
      if (seenSubagentKeys.has(itemKey)) continue;
      seenSubagentKeys.add(itemKey);
      const title = formatSubagentDisplayTitle(task.description?.trim() || "Subagent");
      const list = subagentsByParent.get(parentKey) ?? [];
      list.push({
        key: itemKey,
        id: task.childThreadId ?? null,
        environmentId: parentShell.environmentId,
        providerInstanceId:
          parentShell.runtime?.providerInstanceId ??
          parentShell.modelSelection.instanceId ??
          parentShell.providerInstanceId ??
          null,
        title,
        detail: null,
        tone: "working",
      });
      subagentsByParent.set(parentKey, list);
    }
  }

  needsYou.sort((a, b) => a.rank - b.rank || b.shell.updatedAt.localeCompare(a.shell.updatedAt));

  const working: WorkingThreadEntry[] = workingShells.map(({ key, shell }) => {
    const { status, tone } = resolveWorkingStatus(shell);
    const rawActivityStatus = shell.source.activityRunStatus ?? shell.runtime?.status ?? null;
    const owner =
      rawActivityStatus === "starting" || rawActivityStatus === "queued"
        ? checkoutOwners.get(checkoutKey(shell))
        : undefined;
    const waitingForTitle = owner && owner.id !== shell.id ? owner.title : null;
    const checkoutLabel = shell.worktreePath
      ? (shell.branch ?? basenameOfPath(shell.worktreePath))
      : null;
    const checkoutIsLocal = shell.worktreePath === null && shell.branch !== null;
    const subagents = subagentsByParent.get(key) ?? [];
    const subagentCount = Math.max(subagents.length, shell.runningSubagentCount ?? 0);

    return {
      key,
      shell,
      status,
      tone,
      startedAt:
        shell.runtime?.activityStartedAt ??
        shell.latestRun?.startedAt ??
        shell.latestRun?.requestedAt ??
        null,
      checkoutLabel,
      checkoutIsLocal,
      waitingForTitle,
      detail: waitingForTitle ? null : extractShellWorkingDetail(shell),
      subagents,
      subagentCount,
    };
  });

  working.sort((a, b) => b.shell.updatedAt.localeCompare(a.shell.updatedAt));

  return {
    needsYou: needsYou.slice(0, MAX_NEEDS_YOU_THREADS),
    working: working.slice(0, MAX_WORKING_THREADS),
    orphanSubagents,
    workingThreadKeys,
  };
}
