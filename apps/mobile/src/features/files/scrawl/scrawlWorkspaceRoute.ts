import {
  EnvironmentId,
  IssueTrackerKind,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export type ScrawlRoute = {
  readonly key: string;
  readonly name: string;
  readonly params?: object | undefined;
  readonly state?: unknown;
};

export type ScrawlLocation = {
  readonly key: string;
  readonly thread: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId | null;
};

// New routes, credentials, arbitrary files, terminals and browser sessions stay private.
const workspacePages = new Set([
  "Home",
  "SettingsAppearance",
  "SettingsKeyboard",
  "SettingsNavigation",
  "SettingsLanguage",
  "SettingsThreadRows",
  "SettingsNotifications",
  "SettingsProjectGrouping",
  "SettingsOrganization",
  "SettingsAbout",
]);

const isTracker = Schema.is(IssueTrackerKind);
const isName = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value;

export function scrawlLocation(route: ScrawlRoute | undefined): ScrawlLocation | null {
  if (!route || !isName(route.key) || route.state !== undefined || Array.isArray(route.params))
    return null;
  const params = (route.params ?? {}) as Record<string, unknown>;
  const {
    environmentId: host,
    threadId: id,
    projectId,
    tracker,
    scope,
    issueKey,
    repository,
    number,
  } = params;
  const only = (...names: string[]) =>
    Object.keys(params).every((key) => params[key] === undefined || names.includes(key));
  if (host !== undefined && !isName(host)) return null;
  const environmentId = host === undefined ? null : EnvironmentId.make(host);
  // Selecting another detail reuses its navigation key. An outstanding capture belongs to
  // the page that started it even when the same native view now shows a different thread.
  const pageKey = (...identity: ReadonlyArray<string | number | undefined>) =>
    JSON.stringify([route.key, route.name, environmentId, ...identity]);

  if (workspacePages.has(route.name)) {
    return only("environmentId") ? { key: pageKey(), environmentId, thread: null } : null;
  }
  if (environmentId === null) return null;
  if (route.name === "Thread" || route.name === "ThreadReview" || route.name === "ThreadFiles") {
    if (!isName(id) || !only("environmentId", "threadId")) return null;
    return {
      key: pageKey(id),
      environmentId,
      thread: { environmentId, threadId: ThreadId.make(id) },
    };
  }
  const common = ["environmentId", "projectId", "host", "initialSummary"];
  if (!isName(projectId) || (params.host !== undefined && !isName(params.host))) return null;
  if (
    route.name === "Issue" &&
    only(...common, "tracker", "scope", "issueKey", "url") &&
    isTracker(tracker) &&
    isName(scope) &&
    isName(issueKey)
  ) {
    return {
      key: pageKey(projectId, params.host, tracker, scope, issueKey),
      environmentId,
      thread: null,
    };
  }
  if (
    route.name === "PullRequest" &&
    only(...common, "repository", "number", "navigationUrl", "navigationId") &&
    isName(repository) &&
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
  ) {
    return {
      key: pageKey(projectId, params.host, repository, number),
      environmentId,
      thread: null,
    };
  }
  return null;
}

export function matchesScrawlOrigin(location: ScrawlLocation | null, origin: ScopedThreadRef) {
  if (
    !location ||
    (location.environmentId !== null && location.environmentId !== origin.environmentId)
  )
    return false;
  return (
    location.thread === null ||
    (location.thread.environmentId === origin.environmentId &&
      location.thread.threadId === origin.threadId)
  );
}

// These two panes are part of the page itself on a split display.
export function scrawlPageInspector(route: string | undefined, pane: string | undefined) {
  return (
    (route === "ThreadFiles" && pane === "route") ||
    (route === "ThreadReview" && pane === "changes")
  );
}
