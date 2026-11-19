import {
  IssueTrackerConnectionError,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  WS_METHODS,
  issueTrackerBindingScopes,
  type EnvironmentId,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
  type IssueTrackerProjectBinding,
  type ProjectId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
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

export function boundIssueTrackerScopes(
  tracker: TrackerAccount,
  binding: IssueTrackerProjectBinding | undefined,
): ReadonlyArray<string> {
  return binding !== undefined && issueTrackerBindingIsFor(binding, tracker)
    ? issueTrackerBindingScopes(binding)
    : [];
}

export function issueTrackerBindingFor(
  { tracker, accountId }: TrackerAccount,
  current: ReadonlyArray<string>,
  scopes: ReadonlyArray<string>,
): IssueTrackerProjectBinding | null {
  const kept = current.filter((key) => scopes.includes(key));
  const [scope, ...additionalScopes] = [...kept, ...scopes.filter((key) => !kept.includes(key))];
  if (scope === undefined) return null;
  return {
    tracker,
    ...(accountId === undefined ? {} : { accountId }),
    scope,
    ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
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

export function hasIssueTrackerTeams(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
): boolean {
  return (
    tracker.scopes.length > 0 ||
    Object.values(bindings).some((binding) => issueTrackerBindingIsFor(binding, tracker))
  );
}

export interface MergedIssueTrackerConnections {
  readonly answers: ReadonlyArray<readonly [EnvironmentId, IssueTrackerConnectionList]>;
  readonly error: string | null;
  readonly isPending: boolean;
}

const NO_CONNECTIONS: MergedIssueTrackerConnections = {
  answers: [],
  error: null,
  isPending: false,
};

/** Every environment's standalone trackers at once, for the teams the Issues page browses. */
export function createMergedIssueTrackerConnectionsAtoms<E>(
  connections: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<IssueTrackerConnectionList, E>>,
  formatError: (cause: Cause.Cause<E>) => string,
) {
  const empty = Atom.make(NO_CONNECTIONS).pipe(Atom.withLabel("issue-trackers:merged:empty"));
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedIssueTrackerConnections => {
      const answers: Array<readonly [EnvironmentId, IssueTrackerConnectionList]> = [];
      let error: string | null = null;
      let isPending = false;
      for (const environmentId of JSON.parse(key) as ReadonlyArray<EnvironmentId>) {
        const result = get(connections({ environmentId, input: {} }));
        isPending ||= result.waiting;
        if (result._tag === "Failure" && error === null) error = formatError(result.cause);
        const value = Option.getOrNull(AsyncResult.value(result));
        if (value !== null) answers.push([environmentId, value]);
      }
      return { answers, error, isPending };
    }).pipe(Atom.withLabel(`issue-trackers:merged:${key}`)),
  );
  return {
    atom: (environmentIds: ReadonlyArray<EnvironmentId>) =>
      environmentIds.length === 0 ? empty : family(JSON.stringify([...environmentIds].sort())),
    refresh: (
      registry: AtomRegistry.AtomRegistry,
      environmentIds: ReadonlyArray<EnvironmentId>,
    ) => {
      for (const environmentId of environmentIds)
        registry.refresh(connections({ environmentId, input: {} }));
    },
  };
}
