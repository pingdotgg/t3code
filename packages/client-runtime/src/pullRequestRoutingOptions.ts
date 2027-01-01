import { type M, mSource, msg, type Msg } from "gt-i18n";

import type { ConnectionCatalogEntry } from "./connection/catalog.ts";
import { connectionCatalogDisplayUrl } from "./connection/presentation.ts";
import {
  type PullRequestRoutingPermission,
  pullRequestRoutingPermissionFor,
} from "./connection/pullRequestRoutingPermissions.ts";

/** What a machine may be trusted with when pull requests are read through other machines. */
export const PULL_REQUEST_ROUTING_OPTIONS: ReadonlyArray<{
  readonly value: PullRequestRoutingPermission;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    value: "off",
    label: msg({ context: "pull request routing permission" })`Off`,
    description: msg("Keep source control requests on this environment."),
  },
  {
    value: "read",
    label: msg("Read PRs"),
    description: msg("Share PR data with other enabled environments."),
  },
  {
    value: "read-write",
    label: msg("Read and act"),
    description: msg(
      "Actions may use broader source control permissions than the original environment.",
    ),
  },
];

/** How many machines may share pull request data, for the row that opens the list. */
export const pullRequestRoutingSummary = (
  entries: Iterable<ConnectionCatalogEntry>,
  permissions: Parameters<typeof pullRequestRoutingPermissionFor>[1],
  resolve: M = mSource,
): string => {
  const count = [...entries].filter(
    (entry) => pullRequestRoutingPermissionFor(entry, permissions) !== "off",
  ).length;
  return count === 0
    ? resolve(msg({ context: "pull request routing permission" })`Off`)
    : resolve(msg`${{ count }} on`);
};

/**
 * An environment's name, with its address only where another one has the same name. One reached
 * through T3 Connect has no address, so the end of its id tells it apart.
 */
export function routingEnvironmentLabel(
  entry: ConnectionCatalogEntry,
  entries: Iterable<ConnectionCatalogEntry>,
): string {
  const { environmentId, label } = entry.target;
  const shared = [...entries].some(
    ({ target }) => target.label === label && target.environmentId !== environmentId,
  );
  if (!shared) return label;
  return `${label} · ${connectionCatalogDisplayUrl(entry) ?? `CabriCode Cloud ${environmentId.slice(-4)}`}`;
}
