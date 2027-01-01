import {
  AuthProvidersManageScope,
  type AuthSessionState,
  AuthSettingsWriteScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  defaultInstanceIdForDriver,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  resolveEnvironmentMachineKind,
  type ServerProvider,
} from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, mSource, msg, type Msg, part, plural } from "gt-i18n";

import type {
  EnvironmentPresentation,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";
import {
  type MatrixAside,
  type MatrixEnvironment,
  type MatrixRow,
  matrixState,
  type MatrixState,
  matrixStateLabel,
  needsAttention,
} from "./environmentMatrix.ts";
import { providerClients } from "./providerClients.ts";
import {
  deriveProviderInstanceRows,
  describeProviderInstance,
  isLocalAcpRow,
  localAcpRowLabels,
  type ProviderInstanceEnablement,
  type ProviderInstanceRow,
  readProviderConfigText,
  resolveProviderInstanceEnablement,
  selectedProjectIds,
} from "./providerInstanceSettings.ts";
import {
  getProviderStatusKey,
  installedProviderVersion,
  providerStatusTone,
} from "./providerStatus.ts";
import { hasProviderCompatibilityWarning, providerVersionState } from "./providerUpdate.ts";
import {
  isProviderCheckPending,
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
} from "./state/providerInstanceDisplay.ts";

export interface ProvidersEnvironment extends MatrixEnvironment {
  /** Null while offline, or until its config arrives. */
  readonly config: EnvironmentServerConfig | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly canManage: boolean;
  /** For settings that belong to no provider, such as how often they are checked. */
  readonly canWriteSettings: boolean;
}

/** Reads what Settings → Providers shows about the environments whose ids are given as a JSON array. */
export function createProvidersEnvironmentsAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly providersValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}): (ids: string) => Atom.Atom<ReadonlyArray<ProvidersEnvironment>> {
  const environmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ProvidersEnvironment | null => {
      const presentation = get(input.presentationsAtom).get(environmentId);
      if (presentation === undefined) return null;
      const online = presentation.connection.phase === "connected";
      const session = online ? get(input.sessionStateAtom(environmentId)) : null;
      const grant =
        session === null || session._tag === "Failure"
          ? null
          : AsyncResult.getOrElse(session, () => null);
      return {
        environmentId,
        label: presentation.entry.target.label,
        machine: resolveEnvironmentMachineKind(presentation.serverConfig),
        online,
        config: online ? presentation.serverConfig : null,
        providers: (online ? get(input.providersValueAtom(environmentId)) : null) ?? [],
        canManage: grant !== null && sessionGrantsScope(grant, AuthProvidersManageScope),
        canWriteSettings: grant !== null && sessionGrantsScope(grant, AuthSettingsWriteScope),
      };
    }).pipe(Atom.withLabel(`providers-environment:${environmentId}`)),
  );
  return Atom.family((ids: string) =>
    Atom.make((get) =>
      (JSON.parse(ids) as EnvironmentId[]).flatMap((id) => get(environmentAtom(id)) ?? []),
    ).pipe(Atom.withLabel(`providers-environments:${ids}`)),
  );
}

type ProjectGroups = Parameters<typeof selectedProjectIds>[0];

/** An instance on one environment. */
export interface ProviderCell {
  readonly environment: ProvidersEnvironment & { readonly config: EnvironmentServerConfig };
  readonly instance: ProviderInstanceRow;
  readonly provider: ServerProvider | undefined;
  /** The selected project's checkouts there, or null without one. */
  readonly projectIds: ReadonlyArray<ProjectId> | null;
  readonly name: string;
  /** On there, or in some of the selected project's checkouts. */
  readonly enabled: boolean;
  readonly state: MatrixState;
}

/** One account: an instance, matched across environments. */
export interface ProviderAccountRow extends MatrixRow {
  /** One per instance, for `openProviderPage`. */
  readonly keys: ReadonlyArray<string>;
  readonly driver: string;
  readonly iconUrl: string | undefined;
  readonly accentColor: string | undefined;
  readonly cells: ReadonlyArray<ProviderCell>;
  /** Who it is signed in as, or null when no environment says. */
  readonly account: Account | null;
}

interface Account {
  readonly email: string | undefined;
  readonly workspace: string | undefined;
  /** Null without a custom one; undefined while that couldn't be read. */
  readonly endpoint: string | null | undefined;
}

/** Who an instance is signed in as, or null when its provider doesn't say. */
function accountOf(provider: ServerProvider | undefined): Account | null {
  if (provider === undefined || provider.auth.status === "unauthenticated") return null;
  const { email, workspaceId, endpoint, endpointUnknown } = provider.auth;
  return email === undefined && workspaceId === undefined && endpoint === undefined
    ? null
    : {
        email: email?.toLowerCase(),
        workspace: workspaceId,
        endpoint: endpoint ?? (endpointUnknown === true ? undefined : null),
      };
}

/** Whether a part both report differs, such as two workspaces of one email. */
const accountsDiffer = (left: Account, right: Account): boolean =>
  (["email", "workspace", "endpoint"] as const).some(
    (part) => left[part] !== undefined && right[part] !== undefined && left[part] !== right[part],
  );

/** Whether they share a part, and nothing says they differ. */
const accountsAgree = (left: Account, right: Account): boolean =>
  !accountsDiffer(left, right) &&
  (["email", "workspace", "endpoint"] as const).some(
    (part) => left[part] != null && left[part] === right[part],
  );

/** What two reports of one account say together. */
const mergeAccounts = (left: Account, right: Account): Account => ({
  email: left.email ?? right.email,
  workspace: left.workspace ?? right.workspace,
  endpoint: left.endpoint === undefined ? right.endpoint : left.endpoint,
});

interface Match {
  readonly cells: ProviderCell[];
  readonly account: Account | null;
}

/** Names one instance on one environment, for `openProviderPage`. */
export const providerCellKey = (environmentId: EnvironmentId, instanceId: ProviderInstanceId) =>
  JSON.stringify([environmentId, instanceId]);

const hasEnvironment = (match: Match, cell: ProviderCell) =>
  match.cells.some(
    ({ environment }) => environment.environmentId === cell.environment.environmentId,
  );
const sameName = (left: ProviderCell, right: ProviderCell) =>
  left.name.toLowerCase() === right.name.toLowerCase();

/** Two default instances may be called anything; any other pair needs one name. */
const namesFit = (left: ProviderCell, right: ProviderCell) =>
  (left.instance.isDefault && right.instance.isDefault) || sameName(left, right);

/** Joins rows of one account until no more fit, since joining two can show what a third belongs to. */
function joinMatches(matches: ReadonlyArray<Match>): ReadonlyArray<Match> {
  for (const [index, left] of matches.entries()) {
    const right = matches
      .slice(index + 1)
      .find(
        (candidate) =>
          left.account !== null &&
          candidate.account !== null &&
          accountsAgree(left.account, candidate.account) &&
          candidate.cells.every(
            (cell) =>
              !hasEnvironment(left, cell) && left.cells.every((other) => namesFit(other, cell)),
          ),
      );
    if (right === undefined) continue;
    const joined = {
      cells: [...left.cells, ...right.cells],
      account: mergeAccounts(left.account!, right.account!),
    };
    return joinMatches(
      matches.flatMap((match) => (match === left ? [joined] : match === right ? [] : [match])),
    );
  }
  return matches;
}

/**
 * Matches one provider's instances across environments, whatever order they come in. Instances
 * signed in to different accounts never share a row, and every pair in a row has fitting names. One
 * that would fit two different accounts, because part of its own isn't known, gets its own row. One
 * whose account isn't known at all goes by name, and only when a single signed-in row has it.
 */
function matchAccounts(cells: ReadonlyArray<ProviderCell>): ReadonlyArray<Match> {
  const known = cells.flatMap((cell) => {
    const account = accountOf(cell.provider);
    return account === null ? [] : [{ cell, account }];
  });
  const alone: Match[] = [];
  const defaults: Match[] = [];
  const others: Match[] = [];
  for (const { cell, account } of known) {
    const partners = known.filter(
      (other) =>
        other.cell.environment.environmentId !== cell.environment.environmentId &&
        namesFit(other.cell, cell) &&
        accountsAgree(other.account, account),
    );
    const ambiguous = partners.some((left) =>
      partners.some((right) => accountsDiffer(left.account, right.account)),
    );
    (ambiguous ? alone : cell.instance.isDefault ? defaults : others).push({
      cells: [cell],
      account,
    });
  }
  // Default ones share a row whatever their names, so they go first: another one can then tell
  // whether its name fits all of them.
  const matches: Match[] = [...joinMatches([...joinMatches(defaults), ...others]), ...alone];
  const signedIn = new Set(known.map(({ cell }) => cell));
  const signedInMatches = [...matches];
  for (const cell of cells) {
    if (signedIn.has(cell)) continue;
    const named = (match: Match) => match.cells.some((other) => sameName(other, cell));
    const accounts = signedInMatches.filter(named);
    const match =
      accounts.length === 1 &&
      !hasEnvironment(accounts[0]!, cell) &&
      accounts[0]!.cells.every((other) => namesFit(other, cell))
        ? accounts[0]
        : matches.find(
            (candidate) =>
              candidate.account === null && named(candidate) && !hasEnvironment(candidate, cell),
          );
    if (match === undefined) matches.push({ cells: [cell], account: null });
    else match.cells.push(cell);
  }
  return matches;
}

const MIXED: MatrixState = {
  kind: "off",
  text: msg({ context: "on in some checkouts, off in others" })`Mixed`,
};

export function providerCellState(
  provider: ServerProvider | undefined,
  { enabled, mixed, projectScoped }: ProviderInstanceEnablement,
): MatrixState {
  if (!enabled && !mixed) return { kind: "off" };
  if (provider === undefined) return { kind: "unknown", failed: false };
  if (!isProviderAvailable(provider)) {
    return { kind: "failed", text: msg({ context: "provider status" })`Unavailable` };
  }
  if (provider.status === "disabled") {
    // The device has it off, so nothing checked it for the project that turns it on.
    return !projectScoped ? { kind: "unknown", failed: false } : mixed ? MIXED : { kind: "on" };
  }
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  if (provider.driver !== "acpRegistry" && isProviderCheckPending(provider)) {
    return { kind: "unknown", failed: false };
  }
  if (!provider.installed) return { kind: "failed", text: msg("Not installed") };
  if (provider.auth.status === "unauthenticated") return { kind: "sign-in" };
  const status = getProviderStatusKey({ ...provider, enabled: true });
  if (status === "error") {
    return { kind: "failed", text: msg({ context: "provider status" })`Unavailable` };
  }
  if (status === "warning") return { kind: "failed", text: msg("Needs attention") };
  return mixed
    ? MIXED
    : { kind: "on", text: msg({ context: "a provider that can be used" })`Ready` };
}

/** The agents of the ACP Registry are providers of their own. */
function providerKey({ driver, explicitInstance }: ProviderInstanceRow): string {
  if (driver !== "acpRegistry") return driver;
  const local = readProviderConfigText(explicitInstance?.config, "source") === "local";
  const agent = local ? null : readProviderConfigText(explicitInstance?.config, "agentId");
  return JSON.stringify([driver, agent]);
}

const instanceName = ({ instanceId, driver, explicitInstance }: ProviderInstanceRow): string =>
  resolveProviderInstanceDisplayName({
    instanceId,
    driver,
    displayName: explicitInstance?.displayName,
  });

/**
 * "Claude" for a provider's only account, else "Claude · Work". The grid's column is narrow, so it
 * leads with the part that tells the accounts apart: `account`, with `provider` under it.
 */
function accountName(
  match: Match,
  alone: boolean,
): { readonly name: string; readonly account?: string; readonly provider?: string } {
  const { driver } = match.cells[0]!.instance;
  const names = match.cells.map(({ name }) => name);
  if (driver === "acpRegistry") return { name: names[0]! };
  const provider = resolveProviderInstanceDisplayName({
    instanceId: defaultInstanceIdForDriver(driver),
    driver,
    displayName: undefined,
  });
  const own = alone ? undefined : names.find((name) => name !== provider);
  if (own === undefined) return { name: provider };
  if (!own.toLowerCase().startsWith(provider.toLowerCase())) {
    return { name: `${provider} · ${own}`, account: own, provider };
  }
  const rest = /^[\s·:–—-]+(\S.*)$/u.exec(own.slice(provider.length))?.[1];
  return rest === undefined ? { name: own } : { name: own, account: rest, provider };
}

/** Every account on the environments in scope: what needs you first, then the providers' order. */
export function buildProviderRows(
  environments: ReadonlyArray<ProvidersEnvironment>,
  groups: ProjectGroups,
  selectedProjectKey: string | null,
  resolve: M = mSource,
): ReadonlyArray<ProviderAccountRow> {
  const byProvider = new Map<string, ProviderCell[]>();
  for (const environment of environments) {
    const { config, providers, environmentId } = environment;
    if (config === null) continue;
    const projectIds = selectedProjectIds(groups, selectedProjectKey, environmentId);
    for (const instance of deriveProviderInstanceRows(config.settings, providers)) {
      const provider = providers.find((entry) => entry.instanceId === instance.instanceId);
      const enablement = resolveProviderInstanceEnablement(
        config.settings,
        instance,
        projectIds,
        config.environment.capabilities.projectProviderInstanceOverrides === true,
      );
      const key = providerKey(instance);
      const cells = byProvider.get(key) ?? [];
      cells.push({
        environment: { ...environment, config },
        instance,
        provider,
        projectIds,
        name: instanceName(instance),
        enabled: enablement.enabled || enablement.mixed,
        state: providerCellState(provider, enablement),
      });
      byProvider.set(key, cells);
    }
  }

  const order = (driver: string) => {
    const index = providerClients.definitions.findIndex(({ driverKind }) => driverKind === driver);
    return index < 0 ? providerClients.definitions.length : index;
  };
  const rank = (states: Iterable<MatrixState>) => ([...states].some(needsAttention) ? 0 : 1);
  const rows = [...byProvider.values()]
    .map((cells) => ({
      driver: cells[0]!.instance.driver,
      rank: rank(cells.map(({ state }) => state)),
      rows: accountRows(cells, environments),
    }))
    .sort((left, right) => left.rank - right.rank || order(left.driver) - order(right.driver))
    .flatMap(({ rows }) =>
      [...rows].sort(
        (left, right) =>
          rank(left.states.values()) - rank(right.states.values()) ||
          Number(right.cells.some(({ instance }) => instance.isDefault)) -
            Number(left.cells.some(({ instance }) => instance.isDefault)),
      ),
    );
  const labels = localAcpRowLabels(
    rows.map((row) => ({
      name: row.name,
      local: row.cells.every(({ instance }) => isLocalAcpRow(instance)),
      ...(row.grid === undefined ? {} : { alias: row.grid.name }),
    })),
    resolve,
  );
  return rows.map((row, index) => {
    const label = labels[index];
    return label === undefined
      ? row
      : {
          ...row,
          subtitle: label,
          grid: { name: row.name, detail: [label, row.detail].filter(Boolean).join(" · ") },
        };
  });
}

function accountRows(
  cells: ReadonlyArray<ProviderCell>,
  environments: ReadonlyArray<ProvidersEnvironment>,
): ReadonlyArray<ProviderAccountRow> {
  const matches = matchAccounts(cells);
  const names = matches.map((match) => accountName(match, matches.length === 1));
  return matches.map((match, index) => {
    const first = match.cells[0]!;
    const keys = match.cells.map(({ environment, instance }) =>
      providerCellKey(environment.environmentId, instance.instanceId),
    );
    const { name, account, provider } = names[index]!;
    // Two accounts with one name, such as each machine's own Claude, are told apart by place.
    const detail =
      environments.length > 1 && names.filter((other) => other.name === name).length > 1
        ? match.cells.map(({ environment }) => environment.label).join(", ")
        : undefined;
    const states = new Map<EnvironmentId, MatrixState>();
    for (const { environmentId, online, config } of environments) {
      if (!online) continue;
      states.set(
        environmentId,
        match.cells.find((cell) => cell.environment.environmentId === environmentId)?.state ??
          (config === null
            ? { kind: "unknown", failed: false }
            : { kind: "none", text: msg("Not set up") }),
      );
    }
    return {
      key: keys[0]!,
      keys,
      name,
      detail,
      grid:
        account === undefined
          ? undefined
          : { name: account, detail: [provider, detail].filter(Boolean).join(" · ") },
      states,
      added: new Set(match.cells.map(({ environment }) => environment.environmentId)),
      driver: first.instance.driver,
      iconUrl: match.cells.find(({ provider }) => provider?.iconUrl)?.provider?.iconUrl,
      accentColor: match.cells
        .map(({ instance }) => normalizeProviderAccentColor(instance.explicitInstance?.accentColor))
        .find((color) => color !== undefined),
      cells: match.cells,
      account: match.account,
    };
  });
}

/** What an open account page remembers, to find its account again as environments come and go. */
export interface ProviderPage {
  /** Every instance that has been in its row. */
  readonly keys: ReadonlyArray<string>;
  /** Those that last reported another account, which say nothing about this one while signed out. */
  readonly away: ReadonlyArray<string>;
  /** Who it is signed in as, once known. */
  readonly account: Account | null;
}

export const openProviderPage = (keys: ReadonlyArray<string>): ProviderPage => ({
  keys,
  away: [],
  account: null,
});

/**
 * An account page's row, if any, with what the page should remember next (`page` itself when nothing
 * changed). A row known to be the page's account comes first, then one that doesn't say. One signed
 * in to another account never matches, so a page can't drift onto it.
 */
export function findProviderRow(
  rows: ReadonlyArray<ProviderAccountRow>,
  page: ProviderPage,
): { readonly row: ProviderAccountRow | undefined; readonly page: ProviderPage } {
  const instances = new Map(
    rows.flatMap((row) => row.keys.map((key, index) => [key, { row, cell: row.cells[index]! }])),
  );
  const { account } = page;
  const away = page.keys.filter((key) => {
    const reported = accountOf(instances.get(key)?.cell.provider);
    return account === null || reported === null
      ? page.away.includes(key)
      : !accountsAgree(account, reported);
  });
  const candidates = page.keys.flatMap((key) => {
    const row = instances.get(key)?.row;
    return row === undefined ? [] : [{ key, row }];
  });
  const row =
    account === null
      ? candidates[0]?.row
      : (candidates.find(({ row }) => row.account !== null && accountsAgree(account, row.account))
          ?.row ??
        candidates.find(({ key, row }) => row.account === null && !away.includes(key))?.row);
  const next: ProviderPage = {
    keys: [...new Set([...page.keys, ...(row?.keys ?? [])])],
    away,
    account:
      account === null || !row?.account
        ? (row?.account ?? account)
        : mergeAccounts(account, row.account),
  };
  return { row, page: JSON.stringify(next) === JSON.stringify(page) ? page : next };
}

/** The environments a selected project is on; all of them while none is selected. */
export const providersEnvironmentsInScope = (
  environments: ReadonlyArray<ProvidersEnvironment>,
  groups: ProjectGroups,
  selectedProjectKey: string | null,
): ReadonlyArray<ProvidersEnvironment> =>
  environments.filter(
    ({ environmentId }) =>
      selectedProjectIds(groups, selectedProjectKey, environmentId)?.length !== 0,
  );

export interface ProviderNote {
  /** The color of the dot before the text. */
  readonly dot: ReturnType<typeof providerStatusTone>;
  readonly text: string;
}

/** The state of an environment without the account. `providerCellNote` says the others'. */
export const providerEnvironmentState = (
  row: ProviderAccountRow,
  environment: ProvidersEnvironment,
): string | Msg | null =>
  row.cells.some((cell) => cell.environment.environmentId === environment.environmentId)
    ? null
    : matrixStateLabel(matrixState(row, environment));

/** How an account is doing on one environment: its plan, or what it needs. One line. */
export function providerCellNote(cell: ProviderCell, resolve: M): ProviderNote {
  const { environment, instance, projectIds, provider, enabled } = cell;
  const { enablementNote, summary } = describeProviderInstance(
    { config: environment.config, providers: environment.providers, row: instance, projectIds },
    resolve,
  );
  const dot = providerStatusTone(provider, enabled);
  const says = summary.account ?? summary.headline;
  return {
    dot,
    text:
      enablementNote === undefined || dot === "warning" || dot === "danger"
        ? says
        : `${says} · ${enablementNote}`,
  };
}

/** The second line of a plain row: how the account is doing, or how many environments it needs you on. */
export function providerRowNote(row: ProviderAccountRow, resolve: M): ProviderNote | null {
  const notes = row.cells.map((cell) => providerCellNote(cell, resolve));
  const [first, ...others] = notes;
  if (
    first === undefined ||
    others.every(({ dot, text }) => dot === first.dot && text === first.text)
  )
    return first ?? null;
  const states = row.cells.map(({ state }) => state.kind);
  const failed = states.filter((kind) => kind === "failed").length;
  if (failed > 0) {
    return {
      dot: notes.some(({ dot }) => dot === "danger") ? "danger" : "warning",
      text: resolve(
        msg`${plural(
          { count: failed },
          {
            one: part`${{ count: failed }} needs attention`,
            other: part`${{ count: failed }} need attention`,
          },
        )}`,
      ),
    };
  }
  const signIn = states.filter((kind) => kind === "sign-in").length;
  if (signIn > 0) {
    return {
      dot: "warning",
      text: resolve(
        msg`${plural(
          { count: signIn },
          {
            one: part`${{ count: signIn }} needs sign-in`,
            other: part`${{ count: signIn }} need sign-in`,
          },
        )}`,
      ),
    };
  }
  return notes.find(({ dot }) => dot === "success") ?? first;
}

/** The version an account runs, or null while its environments differ. */
export function providerRowVersion(row: ProviderAccountRow, resolve: M): MatrixAside | null {
  const versions = new Set(row.cells.map(({ provider }) => installedProviderVersion(provider)));
  const [text] = versions;
  if (versions.size !== 1 || text == null) return null;
  const notices = row.cells.flatMap(({ provider, enabled }) => {
    const { advisory, problem } = providerVersionState(
      provider,
      { enabled, dispatching: false },
      resolve,
    );
    const says = problem ?? advisory?.title;
    const strong = problem !== null || (enabled && hasProviderCompatibilityWarning(provider));
    return says === undefined
      ? []
      : [
          {
            tone: strong ? ("warning" as const) : ("muted" as const),
            text: says,
            isUpdate: problem !== null || advisory?.checkFailed !== true,
          },
        ];
  });
  // An environment that could not check must not hide another's update.
  const notice =
    notices.find(({ tone }) => tone === "warning") ??
    notices.find(({ isUpdate }) => isUpdate) ??
    notices[0] ??
    null;
  return { text, notice };
}

/** Why a session can't change a setting of an environment's providers, in one short line, or null. */
export function providerSettingLock({ canManage, config }: ProvidersEnvironment, path: string) {
  if (!canManage) return msg("View only");
  const policy = config?.managedPolicy;
  return policy !== undefined && isManagedSettingPath(policy, path)
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;
}

/** Says which environments this session can only look at. */
export function providersReadOnlyNote(
  environments: ReadonlyArray<ProvidersEnvironment>,
): string | Msg | undefined {
  const locked = environments.filter(({ config, canManage }) => config !== null && !canManage);
  if (locked.length === 0) return undefined;
  return locked.length === 1
    ? msg`This session can view ${{ environment: locked[0]!.label }}'s providers but can't change their settings.`
    : msg`This session can view providers but can't change their settings on: ${{ environments: locked.map(({ label }) => label).join(", ") }}`;
}
