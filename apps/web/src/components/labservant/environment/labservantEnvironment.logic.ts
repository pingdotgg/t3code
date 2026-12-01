import {
  LABSERVANT_SOURCE_TARGET,
  type LabServantCapabilities,
  type LabServantEnabledSnapshot,
  type LabServantEnvironment,
  type LabServantGitSummary,
  type LabServantHealthSummary,
  type LabServantJobSummary,
  type LabServantLogEntry,
  type LabServantQueryResult,
} from "@t3tools/contracts";
import { msg } from "gt-react";

export type LabServantSection = "status" | "health" | "git" | "logs" | "settings";
export type LabServantTab = Exclude<LabServantSection, "status">;

/** One target as the sections show it: an environment, or the source checkout. */
export interface LabServantTargetView {
  readonly target: string;
  readonly environment: LabServantEnvironment | null;
  readonly path: string;
  readonly ready: boolean;
  readonly git: LabServantGitSummary | undefined;
  readonly health: LabServantHealthSummary | undefined;
  readonly activeJob: LabServantJobSummary | null;
  /** The newest finished job, shown while the environment failed or the job just failed. */
  readonly lastJob: LabServantJobSummary | null;
}

const isActive = (job: LabServantJobSummary) => job.status === "running" || job.status === "queued";

export function labservantTargetView(
  snapshot: LabServantEnabledSnapshot,
  target: string,
): LabServantTargetView | null {
  const jobs = snapshot.jobs.filter((job) => job.target === target);
  const activeJob = jobs.findLast(isActive) ?? null;
  const lastJob = jobs.findLast((job) => !isActive(job)) ?? null;
  if (target === LABSERVANT_SOURCE_TARGET) {
    return {
      target,
      environment: null,
      path: snapshot.source.path,
      ready: snapshot.source.ready,
      git: snapshot.source.git,
      health: snapshot.source.health,
      activeJob,
      lastJob,
    };
  }
  const environment = snapshot.environments.find((env) => env.id === target);
  if (environment === undefined) return null;
  return {
    target,
    environment,
    path: environment.path,
    ready: environment.status === "ready",
    git: environment.git,
    health: environment.health,
    activeJob:
      (environment.activeJobId === undefined
        ? null
        : snapshot.jobs.find((job) => job.id === environment.activeJobId)) ?? activeJob,
    lastJob,
  };
}

/**
 * Which sections show, top to bottom. The panel stacks them; the page's pane shows the status and
 * its selected tab. The source has no Git actions or settings, and an environment that is not
 * ready only shows its status (with recovery) until setup finishes.
 */
export function labservantSections(
  view: LabServantTargetView,
  surface: "panel" | "page",
  tab: LabServantTab | undefined,
): ReadonlyArray<LabServantSection> {
  const available: ReadonlyArray<LabServantTab> =
    view.environment === null
      ? ["health", "logs"]
      : view.ready
        ? ["health", "git", "logs", "settings"]
        : ["settings"];
  if (surface === "panel") {
    return ["status", ...available.filter((section) => section !== "settings")];
  }
  const selected = tab ?? (view.ready ? available[0] : undefined);
  return selected !== undefined && available.includes(selected) ? ["status", selected] : ["status"];
}

// ── Menus ────────────────────────────────────────────────────────────────────

export const LABSERVANT_DISABLED_REASONS = {
  permission: msg("This connection can't run LabServant actions."),
  busy: msg("Wait for the running job to finish."),
  notReady: msg("Finish this environment's setup first."),
  unavailable: msg("Not available on this machine"),
  noSite: msg("This environment has no site."),
  dirty: msg("Commit or discard the uncommitted changes first."),
  pendingReturn: msg("Finish Back to master first."),
  onMaster: msg("Already on master."),
  upToDate: msg("Already up to date with master."),
  devRunning: msg("The dev stack is already running."),
  devStopped: msg("The dev stack isn't running."),
  sourceNotReady: msg("The source checkout didn't finish updating."),
} as const;

export type LabServantDisabledReason = keyof typeof LABSERVANT_DISABLED_REASONS;

/** Null when the item can be used; otherwise why not. */
export type ItemState = LabServantDisabledReason | null;

export interface LabServantMenuContext {
  readonly view: LabServantTargetView;
  readonly capabilities: LabServantCapabilities;
  readonly canAct: boolean;
  /** An editor is installed on the server and this connection may open it. */
  readonly canOpenEditor: boolean;
}

export type LabServantActionId =
  | "openSite"
  | "loginLink"
  | "openEditor"
  | "openTerminal"
  | "tablePlus"
  | "finder"
  | "devStart"
  | "devStop"
  | "devRestart"
  | "tasks"
  | "artisan"
  | "migrate"
  | "clearConfig"
  | "dumpAutoload"
  | "resetTests"
  | "changeClient"
  | "remove"
  | "updateSource";

/** Items the menu lists for this target; others are left out, not disabled. */
export function labservantActionIds(
  view: LabServantTargetView,
  canOpenTerminal: boolean,
): ReadonlyArray<LabServantActionId> {
  const ids = labservantTargetActionIds(view);
  return canOpenTerminal ? ids : ids.filter((id) => id !== "openTerminal");
}

function labservantTargetActionIds(view: LabServantTargetView): ReadonlyArray<LabServantActionId> {
  if (view.environment === null) {
    return [
      "openEditor",
      "openTerminal",
      "finder",
      "tasks",
      "artisan",
      "migrate",
      "clearConfig",
      "dumpAutoload",
      "updateSource",
    ];
  }
  return [
    "openSite",
    "loginLink",
    "openEditor",
    "openTerminal",
    "tablePlus",
    "finder",
    "devStart",
    "devStop",
    "devRestart",
    "tasks",
    "artisan",
    "migrate",
    "clearConfig",
    "dumpAutoload",
    "resetTests",
    "changeClient",
    "remove",
  ];
}

const devRunning = (env: LabServantEnvironment) =>
  env.dev !== undefined && env.dev.status !== "stopped" && env.dev.status !== "failed";

export function labservantActionState(
  id: LabServantActionId,
  context: LabServantMenuContext,
): ItemState {
  const { view, capabilities, canAct } = context;
  const env = view.environment;
  const busy = view.activeJob !== null;
  // Opening things on the client needs neither the permission nor an idle environment.
  switch (id) {
    case "openEditor":
      return context.canOpenEditor ? null : "unavailable";
    case "openTerminal":
      return null;
    // The page has no built-in browser, so it opens the site in the system browser.
    case "openSite":
      return env?.siteUrl ? null : "noSite";
    default:
      break;
  }
  if (!canAct) return "permission";
  switch (id) {
    case "tablePlus":
      return capabilities.tablePlus ? null : "unavailable";
    case "finder":
      return capabilities.finder ? null : "unavailable";
    case "loginLink":
      return view.ready ? null : "notReady";
    case "remove":
      // Removing is also how a failed setup is cleaned up.
      return busy ? "busy" : null;
    case "updateSource":
      return busy ? "busy" : null;
    default:
      break;
  }
  if (env !== null && !view.ready) return "notReady";
  if (env === null && !view.ready) return "sourceNotReady";
  switch (id) {
    case "devStart":
      if (env === null) return "unavailable";
      if (devRunning(env)) return "devRunning";
      return busy ? "busy" : null;
    case "devStop":
    case "devRestart":
      if (env === null) return "unavailable";
      return devRunning(env) ? null : "devStopped";
    default:
      return busy ? "busy" : null;
  }
}

export type LabServantGitMenuId =
  | "fetch"
  | "pull"
  | "merge-master"
  | "switch"
  | "checkout"
  | "master";

/** Git menu items for an environment; the source has no Git actions. */
export function labservantGitState(
  id: LabServantGitMenuId,
  view: LabServantTargetView,
  canAct: boolean,
): ItemState {
  const env = view.environment;
  if (env === null) return "unavailable";
  if (!canAct) return "permission";
  if (!view.ready) return "notReady";
  if (view.activeJob !== null) return "busy";
  const pendingReturn = env.pendingReturn !== undefined;
  if (id === "master") {
    if (!pendingReturn && view.git?.branch === "master") return "onMaster";
    return (view.git?.changedFiles ?? 0) > 0 ? "dirty" : null;
  }
  if (pendingReturn) return "pendingReturn";
  if (id === "fetch" || id === "pull") return null;
  if ((view.git?.changedFiles ?? 0) > 0) return "dirty";
  if (id === "merge-master") {
    if (view.git?.branch === "master") return "onMaster";
    return view.git?.behind === 0 ? "upToDate" : null;
  }
  return null;
}

// ── Health ───────────────────────────────────────────────────────────────────

export type LabServantHealthFix =
  | "migrate"
  | "viewLogs"
  | "startDev"
  | "syncEnv"
  | "changeClient"
  | "refresh";

export type LabServantHealthTone = "ok" | "warning" | "error" | "neutral";

export interface LabServantHealthCheck {
  readonly id: string;
  readonly tone: LabServantHealthTone;
  readonly fixes: ReadonlyArray<LabServantHealthFix>;
}

/** The checks Health lists, in LS Manager's order, with the fixes each one's menu offers. */
export function labservantHealthChecks(
  view: LabServantTargetView,
): ReadonlyArray<LabServantHealthCheck> {
  const health = view.health;
  if (health === undefined) return [];
  const env = view.environment;
  const checks: LabServantHealthCheck[] = [
    {
      id: "migrations",
      tone: health.pendingMigrations > 0 ? "warning" : "ok",
      fixes: health.pendingMigrations > 0 ? ["migrate"] : [],
    },
  ];
  if (health.unknownMigrations > 0) {
    checks.push({
      id: "unknownMigrations",
      tone: "warning",
      fixes: env === null ? [] : ["changeClient"],
    });
  }
  checks.push({
    id: "errors",
    tone: health.errorsLastHour > 0 ? "error" : "ok",
    fixes: health.errorsLastHour > 0 ? ["viewLogs"] : [],
  });
  if (env !== null) {
    const running = devRunning(env) || health.vite !== null;
    checks.push({
      id: "dev",
      tone: running ? "ok" : "neutral",
      fixes: running ? [] : ["startDev"],
    });
  }
  if (health.envMissing > 0) checks.push({ id: "env", tone: "warning", fixes: ["syncEnv"] });
  checks.push({
    id: "anonymized",
    tone: health.anonymized === false ? "error" : health.anonymized === true ? "ok" : "neutral",
    fixes: [],
  });
  health.problems.forEach((_, index) =>
    checks.push({ id: `problem:${index}`, tone: "error", fixes: ["refresh"] }),
  );
  return checks;
}

/** Whether a health fix can run now; viewing logs and checking again only read. */
export function labservantHealthFixState(
  fix: LabServantHealthFix,
  context: LabServantMenuContext,
): ItemState {
  switch (fix) {
    case "viewLogs":
      return null;
    case "refresh":
      return context.canAct ? null : "permission";
    case "migrate":
      return labservantActionState("migrate", context);
    case "startDev":
      return labservantActionState("devStart", context);
    case "changeClient":
      return labservantActionState("changeClient", context);
    case "syncEnv":
      if (!context.canAct) return "permission";
      return context.view.activeJob === null ? null : "busy";
  }
}

// ── Logs ─────────────────────────────────────────────────────────────────────

export type LabServantLogLevel = "all" | "warnings" | "errors";

export type LabServantLogTone = "error" | "warning" | "info" | "debug";

export const labservantLogTone = (level: string): LabServantLogTone =>
  /EMERGENCY|ALERT|CRITICAL|ERROR/i.test(level)
    ? "error"
    : /WARNING|NOTICE/i.test(level)
      ? "warning"
      : /DEBUG/i.test(level)
        ? "debug"
        : "info";

export function filterLabServantLogEntries(
  entries: ReadonlyArray<LabServantLogEntry>,
  level: LabServantLogLevel,
  query: string,
): ReadonlyArray<LabServantLogEntry> {
  const needle = query.trim().toLowerCase();
  return entries.filter((entry) => {
    const tone = labservantLogTone(entry.level);
    if (level === "errors" && tone !== "error") return false;
    if (level === "warnings" && tone !== "error" && tone !== "warning") return false;
    return needle === "" || `${entry.message}\n${entry.details}`.toLowerCase().includes(needle);
  });
}

type LogRead = Extract<LabServantQueryResult, { readonly _tag: "logs.read" }>;

/** At most this many entries stay in memory while following a log. */
const FOLLOWED_LOG_LIMIT = 1000;

/**
 * Folds a forward read into the shown entries (newest first). A rotated file restarts from its
 * tail, so its entries replace what was shown.
 */
export function followLabServantLog(
  shown: ReadonlyArray<LabServantLogEntry>,
  read: LogRead,
): ReadonlyArray<LabServantLogEntry> {
  if (read.rotated) return read.entries;
  if (read.entries.length === 0) return shown;
  return [...read.entries, ...shown].slice(0, FOLLOWED_LOG_LIMIT);
}

// ── Artisan ──────────────────────────────────────────────────────────────────

/** Mirrors the server's list, so the dialog asks for the name before the server refuses. */
export function labservantArtisanIsDestructive(line: string): boolean {
  const args = line.trim().split(/\s+/).filter(Boolean);
  const rest =
    args[0] === "php" && args[1] === "artisan"
      ? args.slice(2)
      : args[0] === "artisan"
        ? args.slice(1)
        : args;
  const command = rest.find((arg) => !arg.startsWith("-")) ?? "";
  return /^(migrate:(fresh|reset|refresh|rollback)|db:(wipe|seed)|labservant:users:(anonymize|pseudomize))$/.test(
    command,
  );
}

/** The customer whose data the environment holds. */
export const labservantClientName = (env: LabServantEnvironment) =>
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- a LabServant client is a customer, not an RPC client
  env.client;

/** The name a destructive action must be confirmed with. */
export const labservantConfirmName = (view: LabServantTargetView) =>
  view.environment?.name ?? "labservant";

// Escape sequences: colors, cursor moves and terminal titles.
const ANSI =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** Command output as plain text: dev stacks and artisan print with colors. */
export function labservantPlainOutput(text: string): string {
  return text.replace(ANSI, "");
}
