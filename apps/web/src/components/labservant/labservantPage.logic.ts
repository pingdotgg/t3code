import type {
  ProjectId,
  LabServantClient,
  LabServantCloneProfile,
  LabServantEnabledSnapshot,
  LabServantEnvironment,
  LabServantJobSummary,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

export const LABSERVANT_PREFIX = "labservant.";

const LABSERVANT_TABS = ["health", "git", "logs", "settings"] as const;
export type LabServantTab = (typeof LABSERVANT_TABS)[number];

const LABSERVANT_VIEWS = ["jobs", "source", "settings"] as const;
export type LabServantView = (typeof LABSERVANT_VIEWS)[number];

export interface LabServantSearch {
  /** The T3 Code server. */
  readonly env?: string;
  /** The LabServant environment record id. */
  readonly environment?: string;
  readonly tab?: LabServantTab;
  readonly view?: LabServantView;
  readonly job?: string;
  /** The create dialog is open. */
  readonly create?: true;
}

const sliceParam = (value: string) => value.slice(0, splitsSurrogatePair(value, 200) ? 199 : 200);
const text = (value: unknown) => (typeof value === "string" && value ? sliceParam(value) : null);
const oneOf = <T extends string>(values: ReadonlyArray<T>, value: unknown): T | null =>
  values.find((candidate) => candidate === value) ?? null;

/** The page's address, with anything it doesn't know dropped. */
export function readLabServantSearch(raw: Record<string, unknown>): LabServantSearch {
  const env = text(raw.env);
  const environment = text(raw.environment);
  const tab = oneOf(LABSERVANT_TABS, raw.tab);
  const view = oneOf(LABSERVANT_VIEWS, raw.view);
  const job = text(raw.job);
  const create = raw.create === true || raw.create === "true";
  return {
    ...(env === null ? {} : { env }),
    ...(environment === null ? {} : { environment }),
    ...(tab === null ? {} : { tab }),
    ...(view === null ? {} : { view }),
    ...(job === null ? {} : { job }),
    ...(create ? { create: true as const } : {}),
  };
}

/**
 * The tabs a pane offers, as the sections can fill them: the source has no Git or settings of its
 * own here, and an environment that isn't ready has only its settings.
 */
export function labservantPaneTabs(
  environment: Pick<LabServantEnvironment, "status"> | null,
): ReadonlyArray<LabServantTab> {
  if (environment === null) return ["health", "logs"];
  return environment.status === "ready" ? LABSERVANT_TABS : ["settings"];
}

/** `labservant.ghent` → `ghent`. */
export const shortLabServantName = (name: string) =>
  name.startsWith(LABSERVANT_PREFIX) ? name.slice(LABSERVANT_PREFIX.length) : name;

/** What a person types for a city: lowercase, without the prefix. */
export const normalizeLabServantCity = (input: string) =>
  shortLabServantName(input.trim().toLowerCase());

const CITY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const CITY_MAX = 37;

/** Bytes a new environment copies: the client database, without Telescope for development copies. */
export function labservantCopyBytes(
  database: LabServantClient | undefined,
  profile: LabServantCloneProfile,
): number {
  if (database === undefined) return 0;
  return Math.max(0, database.bytes - (profile === "development" ? database.telemetryBytes : 0));
}

/** Free disk a create needs: the copy with room for indexes, plus the checkout and node_modules. */
export const labservantRequiredBytes = (copyBytes: number) => copyBytes * 1.3 + 4e9;

export type LabServantCreateProblem =
  | "not-configured"
  | "source-not-ready"
  | "no-client"
  | "disk"
  | "invalid-name"
  | "taken";

export function labservantCreateProblem(input: {
  readonly snapshot: Pick<LabServantEnabledSnapshot, "configured" | "source" | "environments">;
  readonly city: string;
  readonly database: LabServantClient | undefined;
  readonly profile: LabServantCloneProfile;
  readonly freeBytes: number | null;
}): LabServantCreateProblem | null {
  if (!input.snapshot.configured.ok) return "not-configured";
  if (!input.snapshot.source.ready) return "source-not-ready";
  if (input.database === undefined || !input.database.available) return "no-client";
  if (
    input.freeBytes !== null &&
    input.freeBytes < labservantRequiredBytes(labservantCopyBytes(input.database, input.profile))
  )
    return "disk";
  if (input.city.length > CITY_MAX || !CITY.test(input.city)) return "invalid-name";
  const name = LABSERVANT_PREFIX + input.city;
  if (input.snapshot.environments.some((environment) => environment.name === name)) return "taken";
  return null;
}

/** A type-the-name confirmation: the exact name, ignoring surrounding spaces. */
export const labservantNameConfirmed = (typed: string, name: string) => typed.trim() === name;

export const isLabServantJobActive = (job: Pick<LabServantJobSummary, "status">) =>
  job.status === "queued" || job.status === "running";

/** Active jobs first, then the newest. */
export function sortLabServantJobs(
  jobs: ReadonlyArray<LabServantJobSummary>,
): ReadonlyArray<LabServantJobSummary> {
  return jobs.toSorted((a, b) => {
    const active = Number(isLabServantJobActive(b)) - Number(isLabServantJobActive(a));
    return active !== 0 ? active : b.createdAt.localeCompare(a.createdAt);
  });
}

/** Pinned first, then by name. */
export function sortLabServantEnvironments(
  environments: ReadonlyArray<LabServantEnvironment>,
): ReadonlyArray<LabServantEnvironment> {
  return environments.toSorted(
    (a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name),
  );
}

/** What T3 does once a job it started from the page finishes well. */
export type LabServantFollowUp =
  | { readonly kind: "add-project" }
  | { readonly kind: "archive-project"; readonly projectId: ProjectId };

/** The pending follow-ups whose job has ended, with how it ended; the caller runs only `done` ones. */
export function settleLabServantFollowUps<F>(
  pending: ReadonlyMap<string, F>,
  jobs: ReadonlyArray<LabServantJobSummary>,
): ReadonlyArray<{
  readonly jobId: string;
  readonly followUp: F;
  readonly job: LabServantJobSummary;
}> {
  return [...pending].flatMap(([jobId, followUp]) => {
    const job = jobs.find((candidate) => candidate.id === jobId);
    return job === undefined || isLabServantJobActive(job) ? [] : [{ jobId, followUp, job }];
  });
}

export type LabServantPaletteAction =
  | "open"
  | "new"
  | "update-source"
  | "show-panel"
  | "back-to-master"
  | "migrate"
  | "open-site"
  | "login-link";

/**
 * Which LabServant palette entries apply. `snapshot` is the server's whose page would open;
 * `thread` is the active thread's LabServant target on its own server, if any.
 */
export function labservantPaletteActions(input: {
  readonly reachable: boolean;
  readonly canAct: boolean;
  readonly snapshot: LabServantEnabledSnapshot | null;
  readonly thread: {
    readonly target: string;
    readonly snapshot: LabServantEnabledSnapshot;
    readonly canAct: boolean;
    readonly canShowPanel: boolean;
  } | null;
}): ReadonlyArray<LabServantPaletteAction> {
  if (!input.reachable) return [];
  const actions: LabServantPaletteAction[] = ["open"];
  const ready = input.snapshot !== null && input.snapshot.configured.ok && input.canAct;
  if (ready && input.snapshot?.source.ready === true) actions.push("new");
  if (
    ready &&
    !input.snapshot?.jobs.some((job) => job.target === "source" && isLabServantJobActive(job))
  )
    actions.push("update-source");
  const thread = input.thread;
  if (thread === null) return actions;
  if (thread.canShowPanel) actions.push("show-panel");
  const environment = thread.snapshot.environments.find(
    (candidate) => candidate.id === thread.target,
  );
  if (environment === undefined) return actions;
  const usable = environment.status === "ready" && thread.canAct;
  const idle = environment.activeJobId === undefined;
  const offMaster =
    environment.pendingReturn !== undefined ||
    (environment.git !== undefined && environment.git.branch !== "master");
  if (usable && idle && offMaster) actions.push("back-to-master");
  if (usable && idle) actions.push("migrate");
  if (environment.siteUrl !== null) actions.push("open-site");
  if (usable) actions.push("login-link");
  return actions;
}
