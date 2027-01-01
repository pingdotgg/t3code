import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { sourceControlClients } from "../sourceControlClients.ts";

/**
 * The path each host is mounted below, as an environment's pull request replies name it. A
 * project's identity covers only its own folder, not the repositories it tracks in other folders.
 */
export const repliedServerPathsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(Atom.keepAlive),
);

function record(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  host: string | undefined,
  serverPath: string | undefined,
) {
  const key = host?.toLowerCase();
  if (key === undefined || serverPath === undefined) return;
  const paths = repliedServerPathsAtom(environmentId);
  const known = registry.get(paths);
  if (known.get(key) === serverPath) return;
  registry.set(paths, new Map(known).set(key, serverPath));
}

export const recordListServerPaths = (
  target: { readonly environmentId: EnvironmentId },
  value: {
    readonly providers: ReadonlyArray<{
      readonly host: string;
      readonly serverPath?: string | undefined;
    }>;
  },
  registry: AtomRegistry.AtomRegistry,
) =>
  Effect.sync(() => {
    for (const { host, serverPath } of value.providers) {
      record(registry, target.environmentId, host, serverPath);
    }
  });

export const recordServerPath = (
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly host?: string | undefined };
  },
  value: { readonly url: string; readonly serverPath?: string | undefined },
  registry: AtomRegistry.AtomRegistry,
) =>
  Effect.sync(() => {
    if (value.serverPath === undefined) return;
    const host =
      target.input.host ?? sourceControlClients.parseChangeRequestUrl(value.url)?.link.host;
    record(registry, target.environmentId, host, value.serverPath);
  });
