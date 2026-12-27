import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { sourceControlClients } from "../sourceControlClients.ts";

/**
 * What an environment's pull request replies tell about its hosts: under a host, the path it is
 * mounted below; under `host/repository`, that this name is the server's own and has no path to
 * leave out, though it starts like one. A project's identity covers only its own folder, not the
 * repositories it tracks in other folders.
 */
export const repliedServerPathsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(Atom.keepAlive),
);

/** Whether `repository` on a host below `serverPath` can be read as a web name with that path. */
export function startsLikeServerPath(repository: string, serverPath: string) {
  return repository.toLowerCase().startsWith(`${serverPath.toLowerCase()}/`);
}

function record(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  host: string | undefined,
  serverPath: string | undefined,
  item?: { readonly repository: string; readonly url: string },
) {
  const key = host?.toLowerCase();
  if (key === undefined || serverPath === undefined) return;
  const paths = repliedServerPathsAtom(environmentId);
  const known = registry.get(paths);
  // The item's address has its web name. A name that differs from it is the server's own.
  const nativeKey =
    item !== undefined &&
    startsLikeServerPath(item.repository, serverPath) &&
    sourceControlClients.parseChangeRequestUrl(item.url)?.link.repository.toLowerCase() !==
      item.repository.toLowerCase()
      ? `${key}/${item.repository.toLowerCase()}`
      : undefined;
  if (known.get(key) === serverPath && (nativeKey === undefined || known.has(nativeKey))) return;
  const next = new Map(known).set(key, serverPath);
  if (nativeKey !== undefined) next.set(nativeKey, serverPath);
  registry.set(paths, next);
}

export const recordListServerPaths = (
  target: { readonly environmentId: EnvironmentId },
  value: {
    readonly providers: ReadonlyArray<{
      readonly host: string;
      readonly serverPath?: string | undefined;
    }>;
    readonly entries: ReadonlyArray<{
      readonly host: string;
      readonly repository: string;
      readonly url: string;
    }>;
  },
  registry: AtomRegistry.AtomRegistry,
) =>
  Effect.sync(() => {
    for (const { host, serverPath } of value.providers) {
      record(registry, target.environmentId, host, serverPath);
      if (serverPath === undefined) continue;
      // Only a list from a server below a path is read for names.
      for (const entry of value.entries) {
        if (entry.host.toLowerCase() === host.toLowerCase()) {
          record(registry, target.environmentId, host, serverPath, entry);
        }
      }
    }
  });

export const recordServerPath = (
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly host?: string | undefined };
  },
  value: {
    readonly repository: string;
    readonly url: string;
    readonly serverPath?: string | undefined;
  },
  registry: AtomRegistry.AtomRegistry,
) =>
  Effect.sync(() => {
    if (value.serverPath === undefined) return;
    const host =
      target.input.host ?? sourceControlClients.parseChangeRequestUrl(value.url)?.link.host;
    record(registry, target.environmentId, host, value.serverPath, value);
  });
