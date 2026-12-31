import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SourceControlDiscoveryResult,
  VcsDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type M, msg, type Msg } from "gt-i18n";

import { sourceControlInstallHintText } from "./contractLabels.ts";
import {
  type MatrixEnvironment,
  type MatrixRow,
  type MatrixState,
  matrixState,
  matrixStateLabel,
} from "./environmentMatrix.ts";

type Discovery = AsyncResult.AsyncResult<SourceControlDiscoveryResult, unknown>;

export interface VersionControlRow extends MatrixRow {
  readonly kind: string;
  /** What each environment reported, for the row's details. */
  readonly items: ReadonlyMap<EnvironmentId, VcsDiscoveryItem>;
}

/** Git, jj and the like once each, with the version every environment has. */
export function versionControlRows(
  environments: ReadonlyArray<MatrixEnvironment>,
  discoveries: ReadonlyMap<EnvironmentId, Discovery>,
): ReadonlyArray<VersionControlRow> {
  const read = environments.map(({ environmentId }) => {
    const discovery = discoveries.get(environmentId);
    return {
      environmentId,
      failed: discovery?._tag === "Failure",
      data: discovery === undefined ? null : AsyncResult.getOrElse(discovery, () => null),
    };
  });
  const kinds = new Map<string, Map<EnvironmentId, VcsDiscoveryItem>>();
  for (const { environmentId, data } of read) {
    for (const item of data?.versionControlSystems ?? []) {
      const items = kinds.get(item.kind) ?? new Map<EnvironmentId, VcsDiscoveryItem>();
      kinds.set(item.kind, items.set(environmentId, item));
    }
  }
  return [...kinds].map(([kind, items]) => {
    const states = new Map<EnvironmentId, MatrixState>();
    for (const { environmentId, data, failed } of read) {
      const item = items.get(environmentId);
      if (data === null) states.set(environmentId, { kind: "unknown", failed });
      else if (item !== undefined) states.set(environmentId, versionState(item));
    }
    const only = environments.length === 1 ? states.get(environments[0]!.environmentId) : undefined;
    return {
      key: kind,
      kind,
      name: [...items.values()][0]!.label,
      states,
      items,
      added: new Set([...states].flatMap(([id, state]) => (state.kind === "on" ? [id] : []))),
      ...(only === undefined ? {} : { count: matrixStateLabel(only) }),
    };
  });
}

/** "2.54.0" of "git version 2.54.0 (Apple Git-156)". */
const versionNumber = (version: string): string | Msg =>
  /\d+(?:\.\d+)+/u.exec(version)?.[0] ?? version;

function versionState(item: VcsDiscoveryItem): MatrixState {
  if (!item.implemented) return { kind: "none", text: msg("Coming soon") };
  return item.status === "available"
    ? {
        kind: "on",
        text: Option.match(item.version, { onNone: () => msg("Installed"), onSome: versionNumber }),
      }
    : { kind: "none", text: msg("Not installed") };
}

/** Each environment's version, or how to install it there. */
export function versionControlDetails(
  row: VersionControlRow,
  environments: ReadonlyArray<MatrixEnvironment>,
  resolve: M,
): string {
  return environments
    .map((environment) => {
      const item = row.items.get(environment.environmentId);
      const text =
        item?.implemented === true && item.status !== "available"
          ? sourceControlInstallHintText(item.installHint, resolve)
          : resolve(matrixStateLabel(matrixState(row, environment)));
      return environments.length === 1 ? text : `${environment.label}: ${text}`;
    })
    .join("\n");
}
