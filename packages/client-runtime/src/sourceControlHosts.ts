import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type {
  SourceControlDiscoveryResult,
  SourceControlProviderDiscoveryItem,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type M, msg, type Msg } from "gt-i18n";

import type { EnvironmentServerConfig } from "./connection/presentation.ts";
import {
  type MatrixEnvironment,
  type MatrixState,
  oddCellOut,
  reportedMatrixRow,
} from "./environmentMatrix.ts";
import { isSourceControlProviderOffered } from "./operations/projects.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";
import {
  readHostCredentialSettings,
  sourceControlProviderName,
  sourceControlClients,
  type SourceControlDefinition,
  sourceControlProviderSummary,
} from "./sourceControlClients.ts";
import { isCredentialSet, sourceControlCredentials } from "./sourceControlCredentials.ts";

export interface SourceControlEnvironment extends MatrixEnvironment {
  readonly serverConfig: EnvironmentServerConfig;
}

type HostSettings = Pick<ServerSettings, "sourceControlHosts">;
type Discovery = AsyncResult.AsyncResult<SourceControlDiscoveryResult, unknown>;

type HostState = "ready" | "signed-out" | "off" | "missing" | "unverified" | "failed" | "checking";

export interface SourceControlHostCell {
  readonly environment: SourceControlEnvironment;
  readonly state: HostState;
  readonly account: string | null;
  /** What its server reported, once it has. */
  readonly item: SourceControlProviderDiscoveryItem | undefined;
}

/** One forge, with how it is doing on every environment. */
export interface SourceControlHostRow {
  readonly kind: SourceControlProviderKind;
  readonly label: string;
  readonly cells: ReadonlyArray<SourceControlHostCell>;
}

/** Every host with a working login is switched off. A refused token can leave such logins too. */
function isTurnedOff(
  { kind, auth }: SourceControlProviderDiscoveryItem,
  settings: HostSettings,
): boolean {
  const usable = (auth.accounts ?? []).filter(({ authenticated }) => authenticated);
  if (usable.length === 0) return false;
  const { hosts } = readHostCredentialSettings(settings, kind);
  return usable.every(({ host }) => hosts[host]?.enabled === false);
}

function hostState(
  item: SourceControlProviderDiscoveryItem,
  settings: HostSettings,
): Pick<SourceControlHostCell, "state" | "account"> {
  const { status, auth } = item;
  return {
    state:
      status !== "available"
        ? "missing"
        : auth.status === "authenticated"
          ? "ready"
          : auth.status === "unknown"
            ? "unverified"
            : isTurnedOff(item, settings)
              ? "off"
              : "signed-out",
    account: auth.status === "authenticated" ? Option.getOrNull(auth.account) : null,
  };
}

function hostCell(
  environment: SourceControlEnvironment,
  item: SourceControlProviderDiscoveryItem | undefined,
  discovery: Discovery | undefined,
): SourceControlHostCell {
  if (item === undefined) {
    const read = discovery !== undefined && AsyncResult.isSuccess(discovery);
    return {
      environment,
      state: read ? "missing" : discovery?._tag === "Failure" ? "failed" : "checking",
      account: null,
      item,
    };
  }
  return { environment, ...hostState(item, environment.serverConfig.settings), item };
}

/** Every forge the environments know, once each. */
export function sourceControlHostRows(
  environments: ReadonlyArray<SourceControlEnvironment>,
  discoveries: ReadonlyMap<EnvironmentId, Discovery>,
): ReadonlyArray<SourceControlHostRow> {
  const read = environments.map((environment) => {
    const discovery = discoveries.get(environment.environmentId);
    const data = discovery === undefined ? null : AsyncResult.getOrElse(discovery, () => null);
    return { environment, discovery, items: data?.sourceControlProviders ?? [] };
  });
  const labels = new Map(
    read.flatMap(({ items }) => items.map(({ kind, label }) => [kind, label] as const)),
  );
  // Servers list only the forges they know, so the first one's order can't place the others.
  const known = sourceControlClients.definitions.map(({ kind }) => kind);
  const order = (kind: SourceControlProviderKind) =>
    known.includes(kind) ? known.indexOf(kind) : known.length;
  const rows = [...labels].sort(([left], [right]) => order(left) - order(right));
  return rows.map(([kind, label]) => ({
    kind,
    label: sourceControlProviderName(kind, label),
    cells: read.map(({ environment, discovery, items }) =>
      hostCell(
        environment,
        items.find((item) => item.kind === kind),
        discovery,
      ),
    ),
  }));
}

const STATE_TEXT: Record<HostState, string | Msg> = {
  ready: msg("Signed in"),
  "signed-out": msg("Not signed in"),
  off: msg("Turned off"),
  missing: msg("Not available"),
  unverified: msg("Couldn't verify"),
  failed: msg("Couldn't check"),
  checking: msg("Checking…"),
};

/** How a forge is doing on one environment, in a few words. */
export const sourceControlHostState = (
  { state, account }: Pick<SourceControlHostCell, "state" | "account">,
  resolve: M,
): string =>
  account === null ? resolve(STATE_TEXT[state]) : resolve(msg`Signed in as ${{ account }}`);

/** How a forge is doing, for its own page; `details` is null where the line says it all. */
export function sourceControlItemStatus(
  item: SourceControlProviderDiscoveryItem,
  settings: HostSettings,
  resolve: M,
): { readonly line: string; readonly details: string | null } {
  const cell = hostState(item, settings);
  const definition = sourceControlClients.find(item.kind);
  const detail = Option.getOrNull(item.auth.detail);
  const details =
    cell.state === "signed-out" && definition !== undefined && !definition.credentials
      ? // Before anything is saved, the server only says to fill in the fields on this same page.
        sourceControlCredentials(settings, definition, resolve).some(isCredentialSet)
        ? detail
        : null
      : cell.state === "ready" && detail === null
        ? null
        : cell.state === "signed-out" && detail !== null
          ? detail
          : sourceControlProviderSummary(item, resolve);
  return {
    line: [Option.getOrNull(item.version), sourceControlHostState(cell, resolve)]
      .filter(Boolean)
      .join(" · "),
    details,
  };
}

/** A forge as a table row. A missing sign-in is only marked where another environment has one. */
export function sourceControlHostMatrixRow({ kind, label, cells }: SourceControlHostRow) {
  const used = cells.some(({ state }) => state === "ready");
  const matrixStateOf = (state: HostState): MatrixState => {
    switch (state) {
      case "ready":
        return { kind: "on", text: STATE_TEXT.ready };
      case "signed-out":
        return { kind: used ? "sign-in" : "none", text: STATE_TEXT["signed-out"] };
      case "off":
        return { kind: "off" };
      case "missing":
        return { kind: "none", text: STATE_TEXT.missing };
      case "unverified":
      case "failed":
        return { kind: "unknown", failed: true, text: STATE_TEXT[state] };
      case "checking":
        return { kind: "unknown", failed: false };
    }
  };
  const row = reportedMatrixRow(
    kind,
    label,
    cells.map(({ environment, state }) => ({ environment, state: matrixStateOf(state) })),
  );
  const edition = sourceControlClients.find(kind)?.edition;
  return edition === undefined
    ? row
    : { ...row, grid: { name: label.slice(0, -edition.length).trim(), detail: edition } };
}

/** How a forge is doing, in one line: the same everywhere, or where it differs. */
export function sourceControlHostStatus({ cells }: SourceControlHostRow, resolve: M): string {
  const [first] = cells;
  if (first === undefined) return "";
  if (cells.every(({ state }) => state === first.state)) {
    return cells.every(({ account }) => account === first.account)
      ? sourceControlHostState(first, resolve)
      : resolve(STATE_TEXT[first.state]);
  }
  // What it still needs somewhere says more than where it works.
  const differing = oddCellOut(cells, "ready");
  if (differing !== undefined) {
    const environment = differing.environment.label;
    switch (differing.state) {
      case "ready":
        return resolve(msg`Mixed · signed in on ${{ environment }}`);
      case "signed-out":
        return resolve(msg`Mixed · not signed in on ${{ environment }}`);
      case "off":
        return resolve(msg`Mixed · turned off on ${{ environment }}`);
      case "missing":
        return resolve(msg`Mixed · not available on ${{ environment }}`);
      case "checking":
        return resolve(msg`Checking ${{ environment }}…`);
      case "unverified":
        return resolve(msg`Mixed · couldn't verify ${{ environment }}`);
      case "failed":
        return resolve(msg`Mixed · couldn't check ${{ environment }}`);
    }
  }
  return resolve(
    msg`Mixed · signed in on ${{ count: cells.filter(({ state }) => state === "ready").length }} of ${{ total: cells.length }}`,
  );
}

/** Whether the project pickers offer a forge on each environment, for one switch over all of them. */
export const sourceControlOfferTargets = (
  kind: SourceControlProviderKind,
  environments: ReadonlyArray<SourceControlEnvironment>,
  canWrite: (environmentId: EnvironmentId) => boolean,
): ReadonlyArray<SwitchTarget<SourceControlEnvironment>> =>
  environments.map((environment) => {
    const { settings, managedPolicy } = environment.serverConfig;
    const reason = isManagedSettingPath(managedPolicy, `offeredSourceControlProviders.${kind}`)
      ? msg`Managed by ${{ organization: managedPolicy?.organization }}.`
      : canWrite(environment.environmentId)
        ? null
        : msg("No permission to change it");
    return {
      environment,
      on: isSourceControlProviderOffered(settings.offeredSourceControlProviders, kind),
      blocked: { on: reason, off: reason },
    };
  });

/**
 * A forge as Settings can set it up on one environment. A server that would keep an organization's
 * token in plain text gets no credentials to set.
 */
export function sourceControlDefinitionOn(
  kind: SourceControlProviderKind,
  { capabilities }: Pick<ExecutionEnvironmentDescriptor, "capabilities">,
): SourceControlDefinition | undefined {
  const definition = sourceControlClients.find(kind);
  if (
    definition?.credentials?.tokenKey === undefined ||
    capabilities.sourceControlOrganizationTokens === true
  ) {
    return definition;
  }
  const { credentials: _credentials, settings: _settings, ...rest } = definition;
  return rest;
}

/** Whether this app has credentials or logins to set for a forge. */
export const hasSourceControlHostSettings = (kind: SourceControlProviderKind): boolean => {
  const definition = sourceControlClients.find(kind);
  return definition?.credentials !== undefined || definition?.settings !== undefined;
};
