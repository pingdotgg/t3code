import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderCheckPending,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import * as Schema from "effect/Schema";

export type WelcomeAgentState =
  | "checking"
  | "disabled"
  | "install"
  | "signIn"
  | "ready"
  | "attention";

/** An agent's state for new threads on this computer, as the Welcome page words it. */
export function welcomeAgentState(provider: ServerProvider): WelcomeAgentState {
  if (!isProviderAvailable(provider)) return "attention";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (isProviderCheckPending(provider)) {
    return provider.driver === "acpRegistry" ? "attention" : "checking";
  }
  if (!provider.installed) return "install";
  if (provider.auth.status === "unauthenticated") return "signIn";
  if (provider.status === "ready") {
    return provider.compatibilityAdvisory?.status === "broken" ? "attention" : "ready";
  }
  return "attention";
}

const FOUND_ORDER: Partial<Record<WelcomeAgentState, number>> = {
  ready: 0,
  signIn: 1,
  attention: 2,
};

export const agentName = resolveProviderInstanceDisplayName;

// Dev servers register this free agent. It is always ready, so it would tell a new machine it
// is set up; it waits under More agents instead.
const DEV_REPLAY_INSTANCE_ID = ProviderInstanceId.make("devReplay");

/** Claude Code, Codex, and Antigravity head the Welcome page in this order, whatever their state. */
const FIRST_CLASS_AGENT_DRIVERS = ["claudeAgent", "codex", "antigravity"] as const;
type FirstClassAgentDriver = (typeof FIRST_CLASS_AGENT_DRIVERS)[number];
const isFirstClassAgentDriver = (driver: string): driver is FirstClassAgentDriver =>
  FIRST_CLASS_AGENT_DRIVERS.some((candidate) => candidate === driver);

/** Each first-class driver's default instance, else its first. */
export const firstClassAgents = (providers: ReadonlyArray<ServerProvider>) =>
  FIRST_CLASS_AGENT_DRIVERS.flatMap((driver) => {
    const pick =
      providers.find((provider) => provider.instanceId === driver && provider.driver === driver) ??
      providers.find((provider) => provider.driver === driver);
    return pick === undefined ? [] : [pick];
  });

/** Welcome cannot install Copilot, so it guides Copilot's sign-in only once the CLI is there. */
export const welcomeGuidesSignIn = (provider: ServerProvider) =>
  provider.driver === "githubCopilot" &&
  provider.installed &&
  provider.auth.status === "unauthenticated" &&
  provider.setup?.canAuthenticate === true;

/**
 * Whether the Welcome page guides this instance's setup. It guides the first-class rows and a
 * signed-out Copilot, so a second account of a first-class agent, such as `codex-work`, is set up
 * in Settings instead.
 */
export const welcomeGuidesInstance = (
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
) => groupWelcomeAgents(providers).guided.some((provider) => provider.instanceId === instanceId);

/**
 * Guided agents (the first-class ones, then a signed-out Copilot), other agents already on the
 * computer, and agents to add. Ready ones first.
 * `readyCount` leaves out the dev-only replay agent, which goes with the ones to add.
 */
export function groupWelcomeAgents(providers: ReadonlyArray<ServerProvider> | null) {
  const found: Array<{ readonly provider: ServerProvider; readonly state: WelcomeAgentState }> = [];
  const available: Array<{ readonly provider: ServerProvider; readonly state: WelcomeAgentState }> =
    [];
  const firstClass = firstClassAgents(providers ?? []);
  let checking = providers === null;
  let readyCount = 0;
  for (const provider of providers ?? []) {
    const state = welcomeAgentState(provider);
    const devReplay = provider.instanceId === DEV_REPLAY_INSTANCE_ID;
    if (state === "ready" && !devReplay) readyCount += 1;
    if (state === "checking") checking = true;
    if (firstClass.includes(provider)) continue;
    if (FOUND_ORDER[state] !== undefined && !devReplay) found.push({ provider, state });
    else available.push({ provider, state });
  }
  const byName = (a: ServerProvider, b: ServerProvider) => agentName(a).localeCompare(agentName(b));
  found.sort(
    (a, b) =>
      (FOUND_ORDER[a.state] ?? 0) - (FOUND_ORDER[b.state] ?? 0) || byName(a.provider, b.provider),
  );
  available.sort((a, b) => byName(a.provider, b.provider));
  const guided = [
    ...firstClass,
    ...found.flatMap(({ provider }) => (welcomeGuidesSignIn(provider) ? [provider] : [])),
  ];
  return {
    checking,
    readyCount,
    guided,
    found: found.filter(({ provider }) => !welcomeGuidesSignIn(provider)),
    available,
  };
}

const SAFE_SHELL_BINARY_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;

function quoteBinary(binaryPath: string, fallback: string, os: string): string {
  if (
    SAFE_SHELL_BINARY_PATTERN.test(binaryPath) &&
    (os === "windows" || !binaryPath.includes("\\"))
  ) {
    return binaryPath;
  }
  if (os === "windows") return `& '${binaryPath.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
  if (os === "darwin" || os === "linux") {
    if (binaryPath.startsWith("~/") || binaryPath.startsWith("~\\")) {
      return `~/'${binaryPath.slice(2).replaceAll("'", `'"'"'`)}'`;
    }
    return `'${binaryPath.replaceAll("'", `'"'"'`)}'`;
  }
  return fallback;
}

const platformOf = (os: string) =>
  os === "darwin" || os === "linux" || os === "windows" ? os : "unknown";

/** The vendor's own install script for a first-class agent, or null for any other agent. */
export const installCommandFor = (provider: ServerProvider, os: string) =>
  isFirstClassAgentDriver(provider.driver)
    ? vendorCliInstallCommand(provider.driver, platformOf(os))
    : null;

/**
 * apps/web's terminalCommandFor: the vendor's install script, or the CLI's sign-in once
 * installed. Null when the agent has no such command; Settings handles it.
 */
export function setupCommand(
  provider: ServerProvider,
  os: string,
  binaryPaths: Readonly<Record<string, string>>,
): string | null {
  if (!provider.installed) return installCommandFor(provider, os);
  if (provider.driver !== "claudeAgent" && provider.driver !== "codex") return null;
  const fallback = provider.driver === "claudeAgent" ? "claude" : "codex";
  const binary = quoteBinary(binaryPaths[provider.instanceId] ?? fallback, fallback, os);
  return provider.driver === "claudeAgent" ? `${binary} auth login` : `${binary} login`;
}

const RECENT_PROJECT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_SELECTION_MIN_THREADS = 3;

interface ProjectCandidate {
  readonly path: string;
  readonly alreadyImported: boolean;
  readonly threadCount: number;
  readonly lastActiveAt: string | null;
  readonly git?: unknown;
}

/** apps/web's default pick: recent new repositories, else any new ones, else everything. */
export function defaultProjectPaths(
  candidates: ReadonlyArray<ProjectCandidate>,
  now: number,
  { fallback }: { readonly fallback: boolean },
): ReadonlyArray<string> {
  const fresh = candidates.filter((candidate) => !candidate.alreadyImported);
  const recent = fresh.filter((candidate) => {
    if (candidate.git === null || candidate.lastActiveAt === null) return false;
    if (candidate.threadCount < DEFAULT_SELECTION_MIN_THREADS) return false;
    const lastActiveAt = Date.parse(candidate.lastActiveAt);
    return lastActiveAt >= now - RECENT_PROJECT_WINDOW_MS && lastActiveAt <= now;
  });
  const picks = !fallback || recent.length > 0 ? recent : fresh.length > 0 ? fresh : candidates;
  return picks.map((candidate) => candidate.path);
}

/**
 * apps/web's useProjectImport refs, by project path: each project's create attempt (its ids, so a
 * second Start sends the same command), the projects whose import finished, those that brought
 * history, and the threads each brought. Kept across Starts so a retry resumes.
 */
export const WelcomeImportProgress = Schema.Struct({
  attempts: Schema.Record(
    Schema.String,
    Schema.Struct({ projectId: ProjectId, commandId: CommandId }),
  ),
  imported: Schema.Record(Schema.String, ProjectId),
  withHistory: Schema.Record(Schema.String, ProjectId),
  threads: Schema.Record(Schema.String, Schema.Number),
});
export type WelcomeImportProgress = typeof WelcomeImportProgress.Type;

export const EMPTY_IMPORT_PROGRESS: WelcomeImportProgress = {
  attempts: {},
  imported: {},
  withHistory: {},
  threads: {},
};

/** apps/web's importedThreadTotal: the threads the selected projects brought, over every Start. */
export const importedThreadTotal = (
  selection: ReadonlyArray<string>,
  progress: WelcomeImportProgress,
) => selection.reduce((total, path) => total + (progress.threads[path] ?? 0), 0);

/**
 * apps/web's resolveOnboardingLandingProject: the first selected project that brought history,
 * else the first whose import finished.
 */
export const landingProject = (
  selection: ReadonlyArray<string>,
  progress: WelcomeImportProgress,
): ProjectId | null =>
  selection.map((path) => progress.withHistory[path]).find((id) => id !== undefined) ??
  selection.map((path) => progress.imported[path]).find((id) => id !== undefined) ??
  null;

/** What apps/web's import warning says, when some of the selection did not import. */
export type WelcomeImportWarning =
  | { readonly kind: "imported-and-skipped"; readonly imported: number; readonly skipped: number }
  | { readonly kind: "skipped"; readonly skipped: number }
  | { readonly kind: "some-history-missing"; readonly imported: number }
  | { readonly kind: "nothing-imported" };

/** apps/web's runImport warning: none when every selected project imported. */
export const importWarning = (input: {
  readonly selected: number;
  readonly importedProjects: number;
  readonly importedThreads: number;
  readonly skippedThreads: number;
}): WelcomeImportWarning | null => {
  if (input.importedProjects >= input.selected) return null;
  if (input.importedThreads > 0 && input.skippedThreads > 0) {
    return {
      kind: "imported-and-skipped",
      imported: input.importedThreads,
      skipped: input.skippedThreads,
    };
  }
  if (input.skippedThreads > 0) return { kind: "skipped", skipped: input.skippedThreads };
  if (input.importedThreads > 0) {
    return { kind: "some-history-missing", imported: input.importedThreads };
  }
  return { kind: "nothing-imported" };
};

/**
 * apps/web's WelcomeImportSelection: a computer's project choices, stored until setup finishes,
 * so a visit to Settings or a restart during setup keeps them. Keys are apps/web's project keys.
 */
export const WelcomeImportSelection = Schema.Struct({
  // Projects listed when the selection changed; projects found later get the defaults.
  knownKeys: Schema.Array(Schema.String),
  keys: Schema.Array(Schema.String),
  // Unchecking the main box also leaves out projects found later, until it is checked again.
  optedOut: Schema.Boolean,
});
export type WelcomeImportSelection = typeof WelcomeImportSelection.Type;

export const welcomeImportSelectionKey = (environmentId: string) =>
  `t3code:welcome-import-selection:${environmentId}`;

/** apps/web's onboardingProjectKey. */
export const onboardingProjectKey = (environmentId: string, path: string) =>
  JSON.stringify([environmentId, path]);

/** apps/web's selection rule: a project the choice knew keeps its pick; a new one gets the default. */
export const pickedPaths = (
  candidates: ReadonlyArray<ProjectCandidate>,
  selection: WelcomeImportSelection | null,
  environmentId: string,
  now: number,
): ReadonlyArray<string> => {
  const defaults = new Set(defaultProjectPaths(candidates, now, { fallback: false }));
  if (selection === null) return [...defaults];
  if (selection.optedOut) return [];
  const known = new Set(selection.knownKeys);
  const keys = new Set(selection.keys);
  return candidates
    .filter((candidate) => {
      const key = onboardingProjectKey(environmentId, candidate.path);
      return known.has(key) ? keys.has(key) : defaults.has(candidate.path);
    })
    .map((candidate) => candidate.path);
};

/** The selection to store once the picks change. */
export const selectionOf = (
  candidates: ReadonlyArray<ProjectCandidate>,
  picked: Readonly<Record<string, boolean>>,
  environmentId: string,
  optedOut = false,
): WelcomeImportSelection => ({
  knownKeys: candidates.map((candidate) => onboardingProjectKey(environmentId, candidate.path)),
  keys: candidates
    .filter((candidate) => picked[candidate.path] === true)
    .map((candidate) => onboardingProjectKey(environmentId, candidate.path)),
  optedOut,
});

/**
 * apps/web's welcomeOffersPhone: the phone joins this computer through T3 Connect, so only the
 * primary's page offers it, with relay access and a policy that allows it.
 */
export const welcomeOffersPhone = (input: {
  readonly isPrimary: boolean;
  readonly canShare: boolean;
  readonly policy: ManagedPolicySummary | undefined;
}) =>
  input.isPrimary &&
  input.canShare &&
  managedCapabilityDenial(input.policy, "remoteClients") === undefined &&
  managedCapabilityDenial(input.policy, "connect") === undefined;
