import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { EnvironmentProject } from "./state/models.ts";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type {
  SourceControlDiscoveryResult,
  SourceControlProviderAuth,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import { type M, msg } from "gt-i18n";

import {
  type AccountRuleLabels,
  accountRuleLabels,
  type HostCredentialSettings,
  hostAccountsFor,
  readHostCredentialSettings,
  projectRepositoryOn,
  sourceControlClients,
  type SourceControlDefinition,
} from "./sourceControlClients.ts";

type DiscoveredAccount = NonNullable<SourceControlProviderAuth["accounts"]>[number];

export interface HostAccountGroup {
  readonly host: string;
  readonly activeAccount: string | null;
  readonly selectable: ReadonlyArray<string>;
  readonly broken: ReadonlyArray<DiscoveredAccount>;
  readonly environmentVariable: string | null;
}

function groupHostAccounts(
  accounts: ReadonlyArray<DiscoveredAccount>,
): ReadonlyArray<HostAccountGroup> {
  const hosts = [...new Set(accounts.map((entry) => entry.host))];
  return hosts.map((host) => {
    const entries = accounts.filter((entry) => entry.host === host);
    const stored = entries.filter((entry) => entry.environmentVariable === undefined);
    const selectable = stored.filter((entry) => entry.authenticated);
    return {
      host,
      activeAccount: (selectable.find((entry) => entry.active) ?? selectable[0])?.account ?? null,
      selectable: selectable.map((entry) => entry.account),
      broken: stored.filter((entry) => !entry.authenticated),
      environmentVariable:
        entries.find((entry) => entry.environmentVariable)?.environmentVariable ?? null,
    };
  });
}

/** A host with no discovered login. Its saved rules stay listed so they can be cleared. */
export function emptyHostAccountGroup(host: string): HostAccountGroup {
  return { host, activeAccount: null, selectable: [], broken: [], environmentVariable: null };
}

/** The discovered hosts, then every other host that still has saved rules. */
export function withSavedRuleHosts(
  groups: ReadonlyArray<HostAccountGroup>,
  hosts: HostCredentialSettings["hosts"],
): ReadonlyArray<HostAccountGroup> {
  const saved = Object.entries(hosts)
    .filter(
      ([host, choice]) =>
        !groups.some((group) => group.host === host) &&
        (Object.keys(choice.owners ?? {}).length > 0 ||
          Object.keys(choice.repositories ?? {}).length > 0),
    )
    .map(([host]) => emptyHostAccountGroup(host));
  return [...groups, ...saved];
}

type AccountRules = Readonly<Record<string, string>>;

const hasRules = (rules: AccountRules | undefined): rules is AccountRules =>
  rules !== undefined && Object.keys(rules).length > 0;

export function nextHostAccountChoices(
  current: HostCredentialSettings["hosts"],
  host: string,
  change: {
    readonly enabled?: boolean;
    readonly account?: string | null;
    readonly owners?: AccountRules;
    readonly repositories?: AccountRules;
  },
): HostCredentialSettings["hosts"] {
  const previous = current[host];
  const enabled = change.enabled ?? previous?.enabled ?? true;
  const account = change.account === undefined ? previous?.account : (change.account ?? undefined);
  const owners = change.owners ?? previous?.owners;
  const repositories = change.repositories ?? previous?.repositories;
  const { [host]: _replaced, ...rest } = current;
  if (enabled && account === undefined && !hasRules(owners) && !hasRules(repositories)) {
    return rest;
  }
  return {
    ...rest,
    [host]: {
      enabled,
      ...(account === undefined ? {} : { account }),
      ...(hasRules(owners) ? { owners } : {}),
      ...(hasRules(repositories) ? { repositories } : {}),
    },
  };
}

/** Sets or, with `null`, clears the login for an owner or `owner/name` repository. */
export function nextAccountRules(
  current: AccountRules | undefined,
  key: string,
  account: string | null,
): AccountRules {
  const normalized = key.trim().toLowerCase();
  const { [normalized]: _replaced, ...rest } = current ?? {};
  return account === null ? rest : { ...rest, [normalized]: account };
}

const sorted = (values: Iterable<string>) =>
  [...values].sort((left, right) => left.localeCompare(right));

/** The owners and repositories of a host's projects that have no rule yet, sorted. */
function accountRuleCandidates(
  labels: AccountRuleLabels,
  choice: HostCredentialSettings["hosts"][string] | undefined,
): { readonly owners: ReadonlyArray<string>; readonly repositories: ReadonlyArray<string> } {
  const unruled = (names: ReadonlyMap<string, string>, rules: AccountRules | undefined) =>
    sorted([...names].filter(([key]) => !Object.hasOwn(rules ?? {}, key)).map(([, name]) => name));
  return {
    owners: unruled(labels.owners, choice?.owners),
    repositories: unruled(labels.repositories, choice?.repositories),
  };
}

/** The saved rules on a host, owners first, each list sorted. */
function accountOverrides(
  labels: AccountRuleLabels,
  choice: HostCredentialSettings["hosts"][string] | undefined,
): ReadonlyArray<{
  readonly kind: "owner" | "repository";
  readonly name: string;
  readonly account: string;
}> {
  const entries = (
    kind: "owner" | "repository",
    names: ReadonlyMap<string, string>,
    rules: AccountRules | undefined,
  ) =>
    sorted(Object.keys(rules ?? {})).map((key) => ({
      kind,
      name: names.get(key) ?? key,
      account: rules![key]!,
    }));
  return [
    ...entries("owner", labels.owners, choice?.owners),
    ...entries("repository", labels.repositories, choice?.repositories),
  ];
}

/** The login a new override starts on: the first one that differs from what it reads as now. */
export function newOverrideAccount(
  group: HostAccountGroup,
  choice: HostCredentialSettings["hosts"][string] | undefined,
  kind: "owner" | "repository",
  name: string,
): string | null {
  const current = effectiveHostAccount(group, choice, kind === "owner" ? "" : name);
  return group.selectable.find((account) => account !== current) ?? group.selectable[0] ?? null;
}

/** The login a repository or owner reads as now: its rules, the host's pin, then the CLI's. */
function effectiveHostAccount(
  group: HostAccountGroup,
  choice: HostCredentialSettings["hosts"][string] | undefined,
  repository: string,
): string | null {
  return (
    hostAccountsFor(choice, repository).find((account) => group.selectable.includes(account)) ??
    group.activeAccount
  );
}

export interface HostAccountSettings {
  readonly group: HostAccountGroup;
  readonly choice: HostCredentialSettings["hosts"][string] | undefined;
  readonly enabled: boolean;
  /** The login picked for the host, or null while it follows the CLI's active one. */
  readonly pinned: string | null;
  /** The picked login is no longer signed in, so the active one is used. */
  readonly stalePin: boolean;
  readonly overrides: ReturnType<typeof accountOverrides>;
  /** Overrides only matter where there is more than one login; saved ones stay visible. */
  readonly showOverrides: boolean;
  readonly candidates: ReturnType<typeof accountRuleCandidates>;
}

/** Resolve tracked folders only when an editable host can offer account overrides. */
export function hostAccountSettings(
  definition: SourceControlDefinition,
  hosts: HostCredentialSettings["hosts"],
  auth: SourceControlProviderAuth,
  projects: ReadonlyArray<EnvironmentProject>,
  writable: boolean,
) {
  const ruled = definition.credentials?.accountRules === true;
  const groups = withSavedRuleHosts(groupHostAccounts(auth.accounts ?? []), hosts);
  const paths =
    ruled &&
    writable &&
    groups.some((group) => group.selectable.length > 1 && hosts[group.host]?.enabled !== false)
      ? projects.flatMap((project) => (project.trackedFolders ?? []).map((folder) => folder.path))
      : [];
  function entries(tracked: ReadonlyArray<RepositoryIdentity>): ReadonlyArray<HostAccountSettings> {
    const identities = [...projects.map((project) => project.repositoryIdentity), ...tracked];
    return groups.map((group) => {
      const choice = hosts[group.host];
      const stalePin = choice?.account !== undefined && !group.selectable.includes(choice.account);
      const labels = accountRuleLabels(definition.kind, group.host, ruled ? identities : []);
      const overrides = accountOverrides(labels, choice);
      return {
        group,
        choice,
        enabled: choice?.enabled ?? true,
        pinned: stalePin ? null : (choice?.account ?? null),
        stalePin,
        overrides,
        showOverrides: ruled && (group.selectable.length > 1 || overrides.length > 0),
        candidates: accountRuleCandidates(labels, choice),
      };
    });
  }
  return { paths, entries };
}

/** Why a host's logins are not used as chosen, or undefined. */
export function hostAccountsNote(
  { group, stalePin }: Pick<HostAccountSettings, "group" | "stalePin">,
  cliName: string,
  resolve: M,
): string | undefined {
  if (group.environmentVariable !== null) {
    return resolve(
      msg`${{ variable: group.environmentVariable }} is set on the server and overrides this choice.`,
    );
  }
  return stalePin
    ? resolve(msg`The chosen login is signed out, so the active ${{ cli: cliName }} login is used.`)
    : undefined;
}

export function hostAccountsLocked(
  policy: ManagedPolicySummary | undefined,
  kind: SourceControlProviderKind,
) {
  return isManagedSettingPath(policy, `sourceControlHosts.${kind}.hosts`);
}

export const hostAccountsPatch = (
  kind: SourceControlProviderKind,
  hosts: HostCredentialSettings["hosts"],
  host: string,
  change: Parameters<typeof nextHostAccountChoices>[2],
): ServerSettingsPatch => ({
  sourceControlHosts: { [kind]: { hosts: nextHostAccountChoices(hosts, host, change) } },
});

/** The same from settings as they are when it is sent, since `hosts` is saved whole. */
export function hostAccountsUpdate(
  settings: Pick<ServerSettings, "sourceControlHosts">,
  kind: SourceControlProviderKind,
  host: string,
  change: (
    choice: HostCredentialSettings["hosts"][string] | undefined,
  ) => Parameters<typeof nextHostAccountChoices>[2],
): ServerSettingsPatch {
  const { hosts } = readHostCredentialSettings(settings, kind);
  return hostAccountsPatch(kind, hosts, host, change(hosts[host]));
}

/** Sets or, with `null`, clears one owner's or repository's login. */
export const accountRuleChange = (
  choice: HostCredentialSettings["hosts"][string] | undefined,
  kind: "owner" | "repository",
  name: string,
  account: string | null,
): Parameters<typeof nextHostAccountChoices>[2] =>
  kind === "owner"
    ? { owners: nextAccountRules(choice?.owners, name, account) }
    : { repositories: nextAccountRules(choice?.repositories, name, account) };

/** The forge of a project's repository, when its logins can be chosen per repository. */
export function ruledForge(identity: RepositoryIdentity | null | undefined) {
  const definition =
    identity?.provider === undefined ? undefined : sourceControlClients.find(identity.provider);
  return definition?.credentials?.accountRules === true ? definition : undefined;
}

/**
 * A project's own login on its forge, or null where there is nothing to choose. Until `discovery`
 * answers nothing is known; after, a host it no longer lists stays, so a saved override can still
 * be cleared.
 */
export function projectAccountChoice(
  settings: Pick<ServerSettings, "sourceControlHosts">,
  identity: RepositoryIdentity | null | undefined,
  discovery: SourceControlDiscoveryResult | null,
) {
  const definition = ruledForge(identity);
  const target = definition === undefined ? null : projectRepositoryOn(definition.kind, identity);
  if (definition === undefined || target === null || discovery === null) return null;
  const { hosts } = readHostCredentialSettings(settings, definition.kind);
  const auth = discovery.sourceControlProviders.find(
    (provider) => provider.kind === definition.kind,
  )?.auth;
  const group =
    groupHostAccounts(auth?.accounts ?? []).find((entry) => entry.host === target.host) ??
    emptyHostAccountGroup(target.host);
  const choice = hosts[target.host];
  const rule = choice?.repositories?.[target.repository.toLowerCase()];
  if (group.selectable.length < 2 && rule === undefined) return null;
  const { owner } = target;
  return {
    definition,
    group,
    owner,
    repository: target.repository,
    enabled: choice?.enabled !== false,
    rule,
    stale: rule !== undefined && !group.selectable.includes(rule),
    defaultAccount: effectiveHostAccount(group, choice, owner),
    patch: (
      latest: Pick<ServerSettings, "sourceControlHosts">,
      account: string | null,
    ): ServerSettingsPatch =>
      hostAccountsUpdate(latest, definition.kind, target.host, (current) =>
        accountRuleChange(current, "repository", target.repository, account),
      ),
  };
}
