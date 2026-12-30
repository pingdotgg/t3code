import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
import { type MatrixEnvironment, oddCellOut } from "./environmentMatrix.ts";
import {
  readHostCredentialSettings,
  sourceControlProviderName,
  sourceControlClients,
} from "./sourceControlClients.ts";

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
const sourceControlHostState = (
  { state, account }: Pick<SourceControlHostCell, "state" | "account">,
  resolve: M,
): string =>
  account === null ? resolve(STATE_TEXT[state]) : resolve(msg`Signed in as ${{ account }}`);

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
