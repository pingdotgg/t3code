import {
  type EnvironmentId,
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { deadlineStore } from "./clock.ts";
import { getProviderClient } from "./providerClients.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";

export type ProviderSkillSourceKind = "app" | "repo" | "project" | "personal" | "system" | "other";

function normalizePathSeparators(pathValue: string): string {
  return pathValue.replaceAll("\\", "/");
}

/** Lowercase before NFC: lowercasing can leave decomposed text, so composing comes last. */
export function providerSkillSearchText(value: string | undefined): string {
  return value?.toLowerCase().normalize("NFC") ?? "";
}

export function dedupeProviderSkillsByName(
  skills: ReadonlyArray<ServerProviderSkill>,
): ServerProviderSkill[] {
  const seenNames = new Set<string>();
  return skills.filter((skill) => {
    const normalizedName = skill.name.trim().toLowerCase();
    if (seenNames.has(normalizedName)) {
      return false;
    }
    seenNames.add(normalizedName);
    return true;
  });
}

/**
 * Exclude disabled and agent-only skills (Claude Code's `user-invocable: false`).
 * Skills the agent cannot start on its own can still be invoked by users in the provider's native form.
 */
export function isProviderSkillUserInvocable(
  skill: Pick<ServerProviderSkill, "enabled" | "userInvocable">,
): boolean {
  return skill.enabled && skill.userInvocable !== false;
}

export function getProviderSkillsForSlashMenu(
  skills: ReadonlyArray<ServerProviderSkill>,
  showSkillsInSlashMenu: boolean,
): ServerProviderSkill[] {
  return showSkillsInSlashMenu
    ? dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable))
    : [];
}

export type ProviderSlashMenuCommand = ServerProviderSlashCommand & {
  readonly menuSkill?: ServerProviderSkill;
};

/** Show the source of a search result without changing the provider's command or the bare / menu. */
export function providerSlashCommandDescription(
  command: ProviderSlashMenuCommand,
  query: string,
  description = command.description ?? "",
): string {
  const skill = command.menuSkill;
  if (!query || !skill?.displayName) return description;

  // Antigravity qualifies plugin skills as plugin:skill. Other display names are free-form.
  const suffix = `:${skill.name}`;
  if (!skill.displayName.endsWith(suffix)) return description;
  const plugin = skill.displayName.slice(0, -suffix.length).trim();
  if (
    !plugin ||
    description === plugin ||
    description.startsWith(`(${plugin})`) ||
    description.startsWith(`${plugin} · `) ||
    description.includes(skill.displayName)
  ) {
    return description;
  }
  return description ? `${plugin} · ${description}` : plugin;
}

export function isExplicitSkillQuery(query: string): boolean {
  return query === "skill" || query.startsWith("skill:");
}

/** Keep direct command matches in provider order, then rank matches found through skills. */
export function matchingProviderSlashCommands(
  commands: ReadonlyArray<ProviderSlashMenuCommand>,
  query: string,
  scoreSkill: (skill: ServerProviderSkill, query: string) => number | null,
): ProviderSlashMenuCommand[] {
  const direct: ProviderSlashMenuCommand[] = [];
  const promoted: Array<{ command: ProviderSlashMenuCommand; score: number }> = [];
  for (const command of commands) {
    if (command.menuSkill && isExplicitSkillQuery(query)) continue;
    if (command.name.toLowerCase().includes(query)) {
      direct.push(command);
    } else if (command.menuSkill) {
      const score = scoreSkill(command.menuSkill, query);
      if (score !== null) promoted.push({ command, score });
    }
  }
  return direct.concat(promoted.sort((a, b) => a.score - b.score).map(({ command }) => command));
}

/**
 * Claude Code lists each user-invocable skill as a native command too; those stay hidden even when skills are.
 * Providers whose same-named commands run natively keep them, and `dedupeSlashMenuItems` drops the skill instead.
 */
export function getProviderSlashCommandsForSlashMenu(
  slashCommands: ReadonlyArray<ServerProviderSlashCommand>,
  skills: ReadonlyArray<ServerProviderSkill>,
  driver: ServerProvider["driver"],
  showSkillsInSlashMenu = true,
): ReadonlyArray<ProviderSlashMenuCommand> {
  const byName = new Map(
    getProviderSkillsForSlashMenu(skills, true).map((skill) => [
      skill.name.trim().toLowerCase(),
      skill,
    ]),
  );
  if (!showSkillsInSlashMenu || !getProviderClient(driver)?.nativeCommandsShadowSkills) {
    return slashCommands.filter((command) => !byName.has(command.name.trim().toLowerCase()));
  }

  // Search runs before deduplication, so the native row must also match on its skill's plugin label.
  return slashCommands.map((command) => {
    const menuSkill = byName.get(command.name.trim().toLowerCase());
    return menuSkill ? { ...command, menuSkill } : command;
  });
}

export function dedupeSlashMenuItems<
  T extends {
    readonly type: string;
    readonly command?: string | ServerProviderSlashCommand;
    readonly skill?: ServerProviderSkill;
  },
>(items: T[]): T[] {
  const commands = new Set<string>();
  for (const item of items) {
    if (item.type === "provider-slash-command" && typeof item.command === "object") {
      commands.add(item.command.name.trim().toLowerCase());
    }
  }
  return items.filter((item) => !item.skill || !commands.has(item.skill.name.trim().toLowerCase()));
}

export function resolveProviderSkillSourceKind(
  skill: Pick<ServerProviderSkill, "path" | "scope">,
): ProviderSkillSourceKind {
  const normalizedPath = normalizePathSeparators(skill.path);
  if (normalizedPath.includes("/.codex/plugins/") || normalizedPath.includes("/.agents/plugins/")) {
    return "app";
  }

  const normalizedScope = skill.scope?.trim().toLowerCase();
  switch (normalizedScope) {
    case "repo":
    case "repository":
      return "repo";
    case "project":
    case "workspace":
    case "local":
      return "project";
    case "user":
    case "personal":
      return "personal";
    case "system":
      return "system";
    case undefined:
    case "":
      return "other";
    default:
      return "other";
  }
}

function resolveProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string | null | undefined,
) {
  if (!cwd) return undefined;
  return provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
}

function hasCompleteProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(snapshot && !isProviderWorkspaceSnapshotPending(snapshot));
}

function hasCurrentProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
  nowMs: number,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(
    snapshot &&
    !isProviderWorkspaceSnapshotPending(snapshot) &&
    isProviderWorkspaceSnapshotCurrent(snapshot, nowMs),
  );
}

// The agent reloads skills on these, but the composer's per-cwd skill list is cached separately.
const SKILL_RELOAD_COMMANDS = new Set(["/reload-skills", "/reload-plugins"]);

export function isSkillReloadCommand(prompt: string): boolean {
  return SKILL_RELOAD_COMMANDS.has(prompt.trim().toLowerCase());
}

export function resolveProviderSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["skills"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.skills ?? provider.skills;
}

export function resolveProviderSlashCommandsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["slashCommands"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.slashCommands ?? provider.slashCommands;
}

/** A project's own provider config can add models that only its workspace snapshot lists. */
function resolveProviderModelsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["models"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.models ?? provider.models;
}

/** Providers keep their identity unless the cwd has its own catalog. */
export function resolveProvidersForCwd<P extends ServerProvider>(
  providers: ReadonlyArray<P>,
  cwd: string | null | undefined,
): ReadonlyArray<P> {
  const resolved = providers.map((provider) => {
    const models = resolveProviderModelsForCwd(provider, cwd);
    return models === provider.models ? provider : { ...provider, models };
  });
  return resolved.every((provider, index) => provider === providers[index]) ? providers : resolved;
}

const WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS = 10_000;
// A cwd that never scans, such as a deleted worktree, would otherwise retry forever.
const WORKSPACE_SNAPSHOT_MAX_ATTEMPTS = 3;

export interface ProviderWorkspaceSnapshotRefreshState {
  /**
   * When the last scan was requested. A request inside the TTL is not
   * repeated, so a client clock ahead of the server's cannot loop rescans.
   */
  readonly requestedAt: number | null;
  /** A failed scan is not retried before this time. */
  readonly retryNotBefore: number | null;
  /** Failed scans within the current request TTL. */
  readonly failedAttempts: number;
  readonly hadSnapshot: boolean;
  /** The server published a partial snapshot and is still discovering. */
  readonly snapshotPending: boolean;
}

const initialProviderWorkspaceSnapshotRefreshState: ProviderWorkspaceSnapshotRefreshState = {
  requestedAt: null,
  retryNotBefore: null,
  failedAttempts: 0,
  hadSnapshot: false,
  snapshotPending: false,
};

/**
 * Decides whether a composer looking at `cwd` should ask the server to rescan
 * the provider's workspace, and when to look again if a retry is due while the
 * server still reports the scan as pending.
 */
function planProviderWorkspaceSnapshotRefresh(
  previous: ProviderWorkspaceSnapshotRefreshState,
  provider: ServerProvider | null | undefined,
  cwd: string,
  now: number,
): {
  readonly state: ProviderWorkspaceSnapshotRefreshState;
  readonly refresh: boolean;
  readonly recheckAt: number | null;
} {
  const hasSnapshot = hasCompleteProviderWorkspaceSnapshot(provider, cwd);
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  const pending = Boolean(snapshot && isProviderWorkspaceSnapshotPending(snapshot));
  // Losing a snapshot (the server dropped it) lifts both the TTL and the retry
  // cooldown so the scan happens at once.
  const lost = previous.hadSnapshot && !hasSnapshot;
  const requestedAt = lost ? null : previous.requestedAt;
  const retryNotBefore =
    lost || (previous.retryNotBefore !== null && now >= previous.retryNotBefore)
      ? null
      : previous.retryNotBefore;
  const state = {
    requestedAt,
    retryNotBefore,
    failedAttempts:
      lost || (requestedAt !== null && now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)
        ? 0
        : previous.failedAttempts,
    hadSnapshot: hasSnapshot,
    snapshotPending: pending,
  };
  const refresh =
    (requestedAt === null || now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS) &&
    !hasCurrentProviderWorkspaceSnapshot(provider, cwd, now) &&
    retryNotBefore === null;
  if (refresh) {
    return { state: { ...state, requestedAt: now }, refresh: true, recheckAt: null };
  }
  return { state, refresh: false, recheckAt: pending ? retryNotBefore : null };
}

/**
 * A scan that failed, or finished without a complete snapshot, cools down
 * before retrying. After the last attempt the request marker stays, so only
 * the TTL (or a snapshot loss) lets the next scan through.
 */
function failProviderWorkspaceSnapshotRefresh(
  state: ProviderWorkspaceSnapshotRefreshState,
  requestedAt: number,
  now: number,
  cooldownMs = WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS,
): ProviderWorkspaceSnapshotRefreshState {
  // A newer request, or a snapshot loss, already superseded this one.
  if (state.requestedAt !== requestedAt) return state;
  const failedAttempts = state.failedAttempts + 1;
  if (failedAttempts >= WORKSPACE_SNAPSHOT_MAX_ATTEMPTS) return { ...state, failedAttempts };
  return {
    ...state,
    requestedAt: null,
    retryNotBefore: cooldownMs === 0 ? null : now + cooldownMs,
    failedAttempts,
  };
}

/**
 * A scan is in flight, or the server is still discovering, for a cwd without a
 * complete snapshot, so its skills and commands may still arrive. A failed scan
 * clears `requestedAt`, and exhausted attempts end it, so this cannot stay true
 * for a scan that will not finish.
 */
export function isProviderWorkspaceSnapshotScanning(
  state: ProviderWorkspaceSnapshotRefreshState | undefined,
): boolean {
  return (
    state !== undefined &&
    (state.requestedAt !== null || state.snapshotPending) &&
    !state.hadSnapshot &&
    state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS
  );
}

type WorkspaceSnapshotStatus = "absent" | "pending" | "complete";

function resolveWorkspaceSnapshotStatus(
  provider: ServerProvider | undefined,
  cwd: string,
): WorkspaceSnapshotStatus {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  if (!snapshot) return "absent";
  return isProviderWorkspaceSnapshotPending(snapshot) ? "pending" : "complete";
}

interface ProviderWorkspaceSnapshotRefreshTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}

/**
 * Keeps one environment/provider/cwd workspace snapshot fresh while mounted:
 * reading scans when it is missing or stale, and refreshing re-checks (the
 * composer does as the user types). It owns the retry timer, so the timer dies
 * with the last subscriber.
 */
export function createProviderWorkspaceSnapshotRefreshAtomFamily(input: {
  readonly providers: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly refreshProviders: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly instanceId: ProviderInstanceId; readonly cwd: string };
    },
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >;
}) {
  // Plain-object keys compare structurally (Effect `Equal`/`Hash`).
  const family = Atom.family((target: ProviderWorkspaceSnapshotRefreshTarget) => {
    const { environmentId, instanceId, cwd } = target;
    const key = `${environmentId}:${instanceId}:${cwd}`;
    const findProvider = (providers: ReadonlyArray<ServerProvider> | null) =>
      providers?.find((provider) => provider.instanceId === instanceId);
    const statusAtom = Atom.make((get) =>
      resolveWorkspaceSnapshotStatus(findProvider(get(input.providers(environmentId))), cwd),
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-status:${key}`));
    type Update = (
      state: ProviderWorkspaceSnapshotRefreshState,
    ) => ProviderWorkspaceSnapshotRefreshState;
    const refreshAtom: Atom.Writable<ProviderWorkspaceSnapshotRefreshState, Update> = Atom.writable(
      (get): ProviderWorkspaceSnapshotRefreshState => {
        get(statusAtom);
        // `once`: unrelated provider updates must not trigger a check.
        const provider = findProvider(get.once(input.providers(environmentId)));
        // oxlint-disable-next-line effecttsgo/global-date -- atom read functions are synchronous, so the refresh plan reads the wall clock directly
        const now = Date.now();
        const previous = get.self<ProviderWorkspaceSnapshotRefreshState>();
        const plan = planProviderWorkspaceSnapshotRefresh(
          previous._tag === "Some" ? previous.value : initialProviderWorkspaceSnapshotRefreshState,
          provider,
          cwd,
          now,
        );
        if (plan.recheckAt !== null) {
          get.addFinalizer(deadlineStore(plan.recheckAt).subscribe(() => get.refreshSelf()));
        }
        if (!plan.refresh) return plan.state;
        const registry = get.registry;
        // Outlives this build on purpose: a rebuild must not drop the retry.
        // Once nothing subscribes, the retry state dies with the node; writing
        // would recreate and rebuild it, which scans again with no subscriber.
        const retry = (cooldownMs?: number) => {
          const node = registry.getNodes().get(refreshAtom);
          if (node === undefined || node.canBeRemoved) return;
          registry.set(refreshAtom, (state) =>
            // oxlint-disable-next-line effecttsgo/global-date -- the retry callback runs outside Effect and stamps when the failure happened
            failProviderWorkspaceSnapshotRefresh(state, now, Date.now(), cooldownMs),
          );
        };
        const retryLater = () => retry();
        void runAtomCommand(
          registry,
          input.refreshProviders,
          { environmentId, input: { instanceId, cwd } },
          { reportFailure: false },
        ).then((result) => {
          const refreshedProvider =
            result._tag === "Success" ? findProvider(result.value.providers) : undefined;
          const snapshot =
            refreshedProvider && resolveProviderWorkspaceSnapshot(refreshedProvider, cwd);
          // A new server timestamp proves progress even when the client clock is ahead.
          // oxlint-disable-next-line effecttsgo/global-date
          const completedAt = Date.now();
          const refreshed =
            hasCompleteProviderWorkspaceSnapshot(refreshedProvider, cwd) &&
            (hasCurrentProviderWorkspaceSnapshot(refreshedProvider, cwd, completedAt) ||
              snapshot?.checkedAt !==
                (provider && resolveProviderWorkspaceSnapshot(provider, cwd))?.checkedAt);
          if (!refreshed) return retryLater();
          // A reply is dropped when the provider changed while it was in flight, such as a
          // SessionStart rescan; ask again at once for the snapshot that change produced.
          const held = findProvider(registry.get(input.providers(environmentId)));
          if (!hasCompleteProviderWorkspaceSnapshot(held, cwd)) retry(0);
        }, retryLater);
        return plan.state;
      },
      (ctx, update: Update) => {
        ctx.setSelf(update(ctx.get(refreshAtom)));
        ctx.refreshSelf();
      },
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-refresh:${key}`));
    return refreshAtom;
  });
  return (
    target: ProviderWorkspaceSnapshotRefreshTarget,
  ): Atom.Atom<ProviderWorkspaceSnapshotRefreshState> =>
    family({ environmentId: target.environmentId, instanceId: target.instanceId, cwd: target.cwd });
}
