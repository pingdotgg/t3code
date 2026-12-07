import { isProviderAvailable, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";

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
  if (!provider.installed && provider.status === "warning" && provider.auth.status === "unknown") {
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

/**
 * Whether the Welcome page guides this instance's setup. It guides only the first-class rows, so
 * a second account of the same agent, such as `codex-work`, is set up in Settings instead.
 */
export const welcomeGuidesInstance = (
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
) => firstClassAgents(providers).some((provider) => provider.instanceId === instanceId);

/**
 * First-class agents, other agents already on the computer, and agents to add. Ready ones first.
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
  return { checking, readyCount, firstClass, found, available };
}

const SAFE_SHELL_BINARY_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;

function quoteBinary(binaryPath: string, fallback: string, os: string): string {
  if (
    SAFE_SHELL_BINARY_PATTERN.test(binaryPath) &&
    (os === "windows" || !binaryPath.includes("\\"))
  ) {
    return binaryPath;
  }
  if (os === "windows") return `& '${binaryPath.replaceAll("'", "''")}'`;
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
