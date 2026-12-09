import {
  IssueTrackerConnectionError,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  WS_METHODS,
  issueTrackerBindingScopes,
  type IssueAutomationCatalog,
  type IssueAutomationRule,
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

export function availableIssueAutomationContainers(
  catalog: Pick<IssueAutomationCatalog, "workspace" | "containers"> | null,
  rules: ReadonlyArray<Pick<IssueAutomationRule, "workspace" | "containerId">>,
) {
  if (catalog === null) return [];
  const workspace = catalog.workspace.toLowerCase();
  const used = new Set(
    rules
      .filter((rule) => rule.workspace.toLowerCase() === workspace)
      .map((rule) => rule.containerId),
  );
  return catalog.containers.filter((container) => !used.has(container.id));
}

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
  const automation = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:issue-trackers:automation",
    tag: WS_METHODS.issueTrackersAutomation,
    refreshIntervalMs: 60_000,
  });
  // Bumped by each credential save, so a mounted catalog drops what the old credential could reach.
  const credentialChanges = Atom.family((_environmentId: string) =>
    Atom.make(0).pipe(Atom.keepAlive),
  );
  const automationCatalog = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:issue-trackers:automation-catalog",
    tag: WS_METHODS.issueTrackersAutomationCatalog,
    refreshTrigger: ({ environmentId }) => credentialChanges(environmentId),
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
    /** Issue status rules, and how each one's last status read went. */
    automation,
    /** A tracker's teams or boards, and with `containerId` that one's workflow statuses. */
    automationCatalog,
    /** Saves a rule the tracker can reach, or removes one with a null rule. */
    saveAutomation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:save-automation",
      tag: WS_METHODS.issueTrackersSaveAutomation,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() =>
          registry.refresh(automation({ environmentId: target.environmentId, input: {} })),
        ),
    }),
    /** Saves a credential the tracker accepted, or removes the stored one with a null token. */
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:connect",
      tag: WS_METHODS.issueTrackersConnect,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => {
          registry.refresh(refresh(target.environmentId));
          registry.update(credentialChanges(target.environmentId), (count) => count + 1);
        }),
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
