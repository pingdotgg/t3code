import {
  AuthProvidersManageScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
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
import { type M, msg, type Msg } from "gt-i18n";

import type {
  EnvironmentPresentation,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";
import {
  type MatrixEnvironment,
  type MatrixRow,
  matrixSignInNote,
  matrixState,
  type MatrixState,
  matrixStateLabel,
  needsAttention,
} from "./environmentMatrix.ts";
import { providerClients } from "./providerClients.ts";
import {
  CLAUDE_DRIVER,
  deriveProviderInstanceRows,
  describeProviderInstance,
  type ProviderInstanceEnablement,
  type ProviderInstanceRow,
  readProviderConfigText,
  resolveProviderInstanceEnablement,
  selectedProjectIds,
} from "./providerInstanceSettings.ts";
import { getProviderStatusKey } from "./providerStatus.ts";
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
  readonly state: MatrixState;
}

/** One account: an instance, matched across environments. */
export interface ProviderAccountRow extends MatrixRow {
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

/** False when any part both report differs, such as two workspaces of one email. */
const accountsAgree = (left: Account, right: Account): boolean => {
  const same = (a: string | null | undefined, b: string | null | undefined) => a != null && a === b;
  const differ = (a: string | null | undefined, b: string | null | undefined) =>
    a !== undefined && b !== undefined && a !== b;
  return (
    !differ(left.email, right.email) &&
    !differ(left.workspace, right.workspace) &&
    !differ(left.endpoint, right.endpoint) &&
    (same(left.email, right.email) ||
      same(left.workspace, right.workspace) ||
      same(left.endpoint, right.endpoint))
  );
};

/** What two reports of one account say together. */
const mergeAccounts = (left: Account, right: Account): Account => ({
  email: left.email ?? right.email,
  workspace: left.workspace ?? right.workspace,
  endpoint: left.endpoint === undefined ? right.endpoint : left.endpoint,
});

interface Match {
  readonly cells: ProviderCell[];
  account: Account | null;
}

const cellKey = (environmentId: EnvironmentId, instanceId: ProviderInstanceId) =>
  JSON.stringify([environmentId, instanceId]);

const hasEnvironment = (match: Match, cell: ProviderCell) =>
  match.cells.some(
    ({ environment }) => environment.environmentId === cell.environment.environmentId,
  );
const hasName = (match: Match, cell: ProviderCell) =>
  match.cells.some(({ name }) => name.toLowerCase() === cell.name.toLowerCase());

/**
 * Matches one provider's instances across environments. Instances signed in to different accounts
 * never share a row. Default ones match when their accounts agree; any other pair also needs the
 * same name. One whose account isn't known goes by name, and only when a single row fits.
 */
function matchAccounts(cells: ReadonlyArray<ProviderCell>): ReadonlyArray<Match> {
  const matches: Match[] = [];
  const known = cells.flatMap((cell) => {
    const account = accountOf(cell.provider);
    return account === null ? [] : [{ cell, account }];
  });
  const detail = ({ email, workspace, endpoint }: Account) =>
    (workspace === undefined ? 0 : 4) +
    (email === undefined ? 0 : 2) +
    (endpoint === undefined ? 0 : 1);
  // The fullest accounts first, so one that names only an email, or whose endpoint couldn't be
  // read, can tell when two rows would fit.
  for (const { cell, account } of [...known].sort(
    (left, right) => detail(right.account) - detail(left.account),
  )) {
    const fits = matches.filter(
      (match) =>
        match.account !== null &&
        accountsAgree(match.account, account) &&
        !hasEnvironment(match, cell) &&
        (hasName(match, cell) ||
          (cell.instance.isDefault && match.cells.some(({ instance }) => instance.isDefault))),
    );
    const named = fits.filter((match) => hasName(match, cell));
    const candidates = named.length > 0 ? named : fits;
    const match = candidates.length === 1 ? candidates[0]! : null;
    if (match === null) {
      matches.push({ cells: [cell], account });
      continue;
    }
    match.cells.push(cell);
    match.account = mergeAccounts(match.account!, account);
  }
  const signedIn = new Set(known.map(({ cell }) => cell));
  const signedInMatches = [...matches];
  for (const cell of cells) {
    if (signedIn.has(cell)) continue;
    const named = (match: Match) => hasName(match, cell) && !hasEnvironment(match, cell);
    // Rows by name, before any instance without an account joined them, so its order can't matter.
    const accounts = signedInMatches.filter((match) => hasName(match, cell));
    const match =
      accounts.length === 1 && named(accounts[0]!)
        ? accounts[0]
        : matches.find((candidate) => candidate.account === null && named(candidate));
    if (match === undefined) matches.push({ cells: [cell], account: null });
    else match.cells.push(cell);
  }
  return matches;
}

const MIXED: MatrixState = {
  kind: "off",
  text: msg({ context: "on in some checkouts, off in others" })`Mixed`,
};

function providerCellState(
  provider: ServerProvider | undefined,
  { enabled, mixed, projectScoped }: ProviderInstanceEnablement,
): MatrixState {
  if (!enabled && !mixed) return { kind: "off" };
  if (provider === undefined) return { kind: "unknown", failed: false };
  if (provider.status === "disabled") {
    // The device has it off, so nothing checked it for the project that turns it on.
    return !projectScoped ? { kind: "unknown", failed: false } : mixed ? MIXED : { kind: "on" };
  }
  if (!isProviderAvailable(provider)) {
    return { kind: "failed", text: msg({ context: "provider status" })`Unavailable` };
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
  return [...byProvider.values()]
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
}

function accountRows(
  cells: ReadonlyArray<ProviderCell>,
  environments: ReadonlyArray<ProvidersEnvironment>,
): ReadonlyArray<ProviderAccountRow> {
  const matches = matchAccounts(cells);
  const names = matches.map((match) => accountName(match, matches.length === 1));
  return matches.map((match, index) => {
    const first = match.cells[0]!;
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
      key: cellKey(first.environment.environmentId, first.instance.instanceId),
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
  /** Its instances, the one it was opened from first. */
  readonly keys: ReadonlyArray<string>;
  /** Who it is signed in as, once known. */
  readonly account: Account | null;
}

export const openProviderPage = (accountKey: string): ProviderPage => ({
  keys: [accountKey],
  account: null,
});

/**
 * An account page's row, with what the page should remember next (`page` itself when nothing
 * changed). An instance that is gone, perhaps because its environment disconnected, stays
 * remembered; one that moved to another row doesn't. A row signed in to another account never
 * matches, so a page can't drift onto it.
 */
export function findProviderRow(
  rows: ReadonlyArray<ProviderAccountRow>,
  page: ProviderPage,
): { readonly row: ProviderAccountRow; readonly page: ProviderPage } | null {
  const rowOf = new Map(
    rows.flatMap((row) =>
      row.cells.map(({ environment, instance }) => [
        cellKey(environment.environmentId, instance.instanceId),
        row,
      ]),
    ),
  );
  for (const key of page.keys) {
    const row = rowOf.get(key);
    if (row === undefined) continue;
    if (page.account !== null && row.account !== null && !accountsAgree(page.account, row.account))
      continue;
    const kept = page.keys.filter((other) => (rowOf.get(other) ?? row) === row);
    const next: ProviderPage = {
      keys: [
        ...kept,
        ...[...rowOf].flatMap(([other, its]) =>
          its === row && !kept.includes(other) ? [other] : [],
        ),
      ],
      account:
        page.account === null || row.account === null
          ? (row.account ?? page.account)
          : mergeAccounts(page.account, row.account),
    };
    return { row, page: JSON.stringify(next) === JSON.stringify(page) ? page : next };
  }
  return null;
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
  readonly tone: "danger" | "warning" | "muted";
  readonly text: string;
}

/** Off on the device, a provider's status is only that, even where a project has it on. */
const saysStatus = ({ provider }: ProviderCell) => provider?.status !== "disabled";

/** The state of an account page's row, or null where `providerCellNote` already says it. */
export function providerEnvironmentState(
  row: ProviderAccountRow,
  environment: ProvidersEnvironment,
): string | Msg | null {
  const state = matrixState(row, environment);
  const cell = row.cells.find(
    (entry) => entry.environment.environmentId === environment.environmentId,
  );
  return needsAttention(state) || (state.kind === "on" && cell !== undefined && saysStatus(cell))
    ? null
    : matrixStateLabel(state);
}

/** What an account needs on one environment, or how it is doing there. */
export function providerCellNote(cell: ProviderCell, resolve: M): ProviderNote | null {
  const { environment, instance, projectIds, state } = cell;
  const { enablementNote, summary } = describeProviderInstance(
    { config: environment.config, providers: environment.providers, row: instance, projectIds },
    resolve,
  );
  const lines = (...parts: ReadonlyArray<string | null | undefined>) =>
    parts.filter(Boolean).join("\n");
  switch (state.kind) {
    case "failed":
      return {
        tone: "danger",
        text: lines(resolve(matrixStateLabel(state)), summary.detail, enablementNote),
      };
    case "sign-in":
      return { tone: "warning", text: lines(resolve(matrixStateLabel(state)), enablementNote) };
    case "on":
      return {
        tone: "muted",
        text: [saysStatus(cell) ? summary.headline : null, enablementNote]
          .filter(Boolean)
          .join(" · "),
      };
    default:
      return enablementNote === undefined ? null : { tone: "muted", text: enablementNote };
  }
}

/** The second line of a plain row: what needs you and where, or with one environment its status. */
export function providerRowNote(
  row: ProviderAccountRow,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M,
): ProviderNote | null {
  const online = environments.filter((environment) => environment.online);
  if (online.length === 1) {
    return row.cells[0] === undefined ? null : providerCellNote(row.cells[0], resolve);
  }
  const failed = online.filter((environment) => matrixState(row, environment).kind === "failed");
  if (failed.length > 0) {
    return {
      tone: "danger",
      text:
        failed.length === 1
          ? `${failed[0]!.label}: ${resolve(matrixStateLabel(matrixState(row, failed[0]!)))}`
          : resolve(msg`Needs attention on ${{ count: failed.length }} environments`),
    };
  }
  const signIn = matrixSignInNote(row, online);
  return signIn === null ? null : { tone: "warning", text: resolve(signIn) };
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

/** Where "Add Claude account" can add one. It is an environment setting, so never for a project. */
export const claudeAccountEnvironments = (
  environments: ReadonlyArray<ProvidersEnvironment>,
  projectSelected: boolean,
): ReadonlyArray<ProvidersEnvironment> =>
  projectSelected
    ? []
    : environments.filter(
        ({ config, canManage }) =>
          config !== null &&
          canManage &&
          isManagedDriverAllowed(config.managedPolicy, CLAUDE_DRIVER),
      );

/** Why a new Claude account has nowhere to go, once the environment chosen for it is gone. */
export const claudeEnvironmentProblem = (
  environments: ReadonlyArray<ProvidersEnvironment>,
): Msg | string =>
  environments.length === 0
    ? msg("The environment is not connected. Reconnect it and try again.")
    : msg("The environment you chose is no longer available. Choose another one.");
