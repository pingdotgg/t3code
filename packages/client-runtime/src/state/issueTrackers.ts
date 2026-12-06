import {
  IssueTrackerConnectionError,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  WS_METHODS,
  issueTrackerBindingScopes,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
  type IssueTrackerProjectBinding,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { mFallback, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";

/**
 * Standalone issue trackers (Linear, Jira) per environment: which are connected, as whom, which
 * scopes they reach, and which project is bound to which scope. One query carries all of it, and
 * every mutation refreshes that query, so the settings page never shows a stale status.
 */
export function createIssueTrackerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const connections = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:issue-trackers:connections",
    tag: WS_METHODS.issueTrackersList,
  });
  const refresh = (environmentId: Parameters<typeof connections>[0]["environmentId"]) =>
    connections({ environmentId, input: {} });
  // Connect, disconnect and bind all edit one environment's tracker state; serialized so a
  // disconnect cannot race the bind of a project to the tracker being removed.
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  return {
    connections,
    /** Saves a credential the tracker accepted, or removes the stored one with a null token. */
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:connect",
      tag: WS_METHODS.issueTrackersConnect,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    bindProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:bind-project",
      tag: WS_METHODS.issueTrackersBindProject,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
  };
}

// Tracker packages name their credential and scope in English, so a sentence is translated only
// when it matches a known tracker's whole sentence; any other tracker keeps the English one.
function knownTrackerSentence(
  english: string,
  candidates: ReadonlyArray<string | Msg>,
  resolve: M,
): string {
  const known = candidates.find((candidate) => mFallback(candidate) === english);
  return known === undefined ? english : resolve(known);
}

const SERVER_TRACKER_DETAILS = [msg("Issues cannot be browsed for this host yet.")];

/** A tracker's `detail` from the issue list, translated when it is a fixed server line. */
export function issueTrackerDetailText(detail: string, resolve: M = mFallback): string {
  return knownTrackerSentence(detail, SERVER_TRACKER_DETAILS, resolve);
}

const isConnectionError = Schema.is(IssueTrackerConnectionError);

/** Why connecting failed, in the tracker's own words rather than the error's "<kind> connection failed:" prefix. */
export function issueTrackerConnectFailure(error: unknown): string | null {
  if (isConnectionError(error)) return error.detail;
  return error instanceof Error ? error.message : null;
}

/** Every project's binding, whichever account it was made with. */
export function issueTrackerBindings(
  list: IssueTrackerConnectionList | null | undefined,
): IssueTrackerConnectionList["bindings"] {
  return { ...list?.bindings, ...list?.accountBindings };
}

/** Whether a project binding reads through this account of the tracker. */
function issueTrackerBindingIsFor(
  binding: IssueTrackerProjectBinding,
  tracker: Pick<IssueTrackerConnection, "tracker" | "accountId">,
): boolean {
  return binding.tracker === tracker.tracker && binding.accountId === tracker.accountId;
}

/**
 * The line under a tracker's name. A connected tracker lists nothing until a project is linked
 * to one of its scopes, so the line says how many are, and what to do when none is.
 */
export function issueTrackerSummary(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
  resolve: M = mFallback,
): string {
  if (!tracker.connected) {
    // Mid-sentence case, keeping an acronym: "personal API key", "API token".
    const credential = tracker.credential.label
      .split(" ")
      .map((word) => (word === word.toUpperCase() ? word : word.toLowerCase()))
      .join(" ");
    return knownTrackerSentence(
      `Not connected. Add your ${credential} to list its issues.`,
      [
        msg("Not connected. Add your personal API key to list its issues."),
        msg("Not connected. Add your API token to list its issues."),
      ],
      resolve,
    );
  }
  if (tracker.account === null)
    return tracker.detail ?? resolve(msg("The saved credential was rejected."));
  const linked = Object.values(bindings).filter((binding) =>
    issueTrackerBindingIsFor(binding, tracker),
  ).length;
  return linked === 0
    ? knownTrackerSentence(
        `Connected as ${tracker.account} · no projects linked yet. Link one to a ${tracker.displayName} ${tracker.scopeNoun} to list its issues.`,
        [
          msg`Connected as ${{ account: tracker.account }} · no projects linked yet. Link one to a Linear team to list its issues.`,
          msg`Connected as ${{ account: tracker.account }} · no projects linked yet. Link one to a Jira project to list its issues.`,
        ],
        resolve,
      )
    : resolve(
        msg`${plural(
          { count: linked },
          {
            one: part`Connected as ${{ account: tracker.account }} · ${{ count: linked }} project linked`,
            other: part`Connected as ${{ account: tracker.account }} · ${{ count: linked }} projects linked`,
          },
        )}`,
      );
}

type TrackerAccount = Pick<IssueTrackerConnection, "tracker" | "accountId">;

export interface IssueTrackerProjectPick {
  readonly scopes: ReadonlyArray<string>;
  readonly subScopes: ReadonlyArray<string>;
}

export function boundIssueTrackerPick(
  tracker: TrackerAccount,
  binding: IssueTrackerProjectBinding | undefined,
): IssueTrackerProjectPick {
  return binding !== undefined && issueTrackerBindingIsFor(binding, tracker)
    ? { scopes: issueTrackerBindingScopes(binding), subScopes: binding.subScopes ?? [] }
    : { scopes: [], subScopes: [] };
}

export function issueTrackerBindingFor(
  {
    tracker,
    accountId,
    scopes: availableScopes,
  }: TrackerAccount & { readonly scopes?: IssueTrackerConnection["scopes"] },
  current: ReadonlyArray<string>,
  scopes: ReadonlyArray<string>,
  currentSubScopes: ReadonlyArray<string> = [],
  subScopes?: ReadonlyArray<string>,
): IssueTrackerProjectBinding | null {
  const kept = current.filter((key) => scopes.includes(key));
  let [scope, ...additionalScopes] = [...kept, ...scopes.filter((key) => !kept.includes(key))];
  if (scope === undefined) return null;
  const scopeSubKeys = (scopeKey: string) =>
    new Set(
      (availableScopes?.find((entry) => entry.key === scopeKey)?.subScopes ?? []).map(
        (sub) => sub.key,
      ),
    );
  let nextSubScopes: ReadonlyArray<string>;
  if (subScopes !== undefined) {
    const keptSub = currentSubScopes.filter((key) => subScopes.includes(key));
    nextSubScopes = [...keptSub, ...subScopes.filter((key) => !keptSub.includes(key))];
  } else if (availableScopes === undefined) {
    nextSubScopes = currentSubScopes;
  } else {
    const allOffered = new Set(
      availableScopes.flatMap((entry) => (entry.subScopes ?? []).map((sub) => sub.key)),
    );
    const remainingOffered = new Set(
      [scope, ...additionalScopes].flatMap((key) => [...scopeSubKeys(key)]),
    );
    // Drop sub-scopes that belonged solely to removed scopes; keep archived/unlisted ids intact.
    nextSubScopes = currentSubScopes.filter(
      (key) => remainingOffered.has(key) || !allOffered.has(key),
    );
  }
  if (nextSubScopes.length > 0 && additionalScopes.length > 0 && availableScopes !== undefined) {
    const boundScopes = [scope, ...additionalScopes];
    const primaryOffered = scopeSubKeys(scope);
    // Keep default issue filing reachable when no known selected sub-scope belongs to the primary scope.
    const ownerScope = nextSubScopes.some((key) => primaryOffered.has(key))
      ? undefined
      : boundScopes.find((key) => {
          const offered = scopeSubKeys(key);
          return nextSubScopes.some((sub) => offered.has(sub));
        });
    if (ownerScope !== undefined) {
      scope = ownerScope;
      additionalScopes = boundScopes.filter((key) => key !== ownerScope);
    }
  }
  // Send explicit `[]` when clearing so the server distinguishes an intentional clear from an older client.
  const includeSubScopes =
    nextSubScopes.length > 0 || subScopes !== undefined || currentSubScopes.length > 0;
  return {
    tracker,
    ...(accountId === undefined ? {} : { accountId }),
    scope,
    ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
    ...(includeSubScopes ? { subScopes: nextSubScopes } : {}),
  };
}

/** The request that saves a project's picks under this account; an unbind names the account. */
export function issueTrackerBindInput(
  projectId: ProjectId,
  { accountId }: TrackerAccount,
  binding: IssueTrackerProjectBinding | null,
): IssueTrackerBindProjectInput {
  return binding === null && accountId !== undefined
    ? { projectId, binding, accountId }
    : { projectId, binding };
}

export function issueTrackerScopeOptions(
  tracker: IssueTrackerConnection,
  bound: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly name: string; readonly addable: boolean }> {
  const offered = new Set(tracker.scopes.map((scope) => scope.key));
  const full = bound.length > MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES;
  return [
    ...tracker.scopes,
    ...bound.filter((key) => !offered.has(key)).map((key) => ({ key, name: key })),
  ].map((scope) => ({ ...scope, addable: !full || bound.includes(scope.key) }));
}

export function issueTrackerSubScopeOptions(
  tracker: IssueTrackerConnection,
  scopes: ReadonlyArray<string>,
  bound: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly name: string; readonly addable: boolean }> {
  if (tracker.subScopeNoun === undefined || scopes.length === 0) return [];
  const offered = new Map<string, string>();
  for (const key of scopes) {
    for (const sub of tracker.scopes.find((entry) => entry.key === key)?.subScopes ?? []) {
      if (!offered.has(sub.key)) offered.set(sub.key, sub.name);
    }
  }
  const sorted = [...offered.entries()]
    .map(([key, name]) => ({ key, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const full = bound.length >= MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES;
  return [
    ...sorted,
    ...bound.filter((key) => !offered.has(key)).map((key) => ({ key, name: key })),
  ].map((sub) => ({ ...sub, addable: !full || bound.includes(sub.key) }));
}

export function issueTrackerSubScopeValue(
  tracker: IssueTrackerConnection,
  bound: ReadonlyArray<string>,
  resolve: M = mFallback,
): string {
  if (bound.length === 0) return issueTrackerAllSubScopesLabel(tracker, resolve);
  const names = new Map(
    tracker.scopes.flatMap((scope) => (scope.subScopes ?? []).map((sub) => [sub.key, sub.name])),
  );
  return bound.map((key) => names.get(key) ?? key).join(", ");
}

/** Complete localized copy for known trackers; unknown trackers fall back to their English noun. */
export const issueTrackerAllSubScopesLabel = (
  tracker: Pick<IssueTrackerConnection, "subScopeNoun">,
  resolve: M = mFallback,
) =>
  knownTrackerSentence(`All ${tracker.subScopeNoun ?? "project"}s`, [msg("All projects")], resolve);

export const issueTrackerSubScopeLabel = (
  tracker: Pick<IssueTrackerConnection, "displayName" | "subScopeNoun">,
  project: string,
  resolve: M = mFallback,
) =>
  knownTrackerSentence(
    `${project} · ${tracker.displayName} ${tracker.subScopeNoun ?? "project"}s`,
    [msg`${{ project }} · Linear projects`],
    resolve,
  );

export function issueTrackerProjectsDescription(
  tracker: Pick<IssueTrackerConnection, "displayName" | "scopeNoun" | "subScopeNoun">,
  resolve: M = mFallback,
): string {
  if (tracker.subScopeNoun === undefined) {
    return resolve(
      msg`Pick one or more ${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }}s for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.`,
    );
  }
  return knownTrackerSentence(
    `Pick one or more ${tracker.displayName} ${tracker.scopeNoun}s for each project, and optionally narrow to specific ${tracker.subScopeNoun}s. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.`,
    [
      msg(
        "Pick one or more Linear teams for each project, and optionally narrow to specific projects. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.",
      ),
    ],
    resolve,
  );
}

export function hasIssueTrackerTeams(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
): boolean {
  return (
    tracker.scopes.length > 0 ||
    Object.values(bindings).some((binding) => issueTrackerBindingIsFor(binding, tracker))
  );
}
