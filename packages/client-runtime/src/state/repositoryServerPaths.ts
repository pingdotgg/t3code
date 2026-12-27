import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { sourceControlClients } from "../sourceControlClients.ts";

/**
 * The path each host is mounted below, as pull request replies name it. A project's identity
 * covers only its own folder, not the repositories it tracks in other folders.
 */
export const repliedServerPathsAtom = Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(
  Atom.keepAlive,
);

function record(
  registry: AtomRegistry.AtomRegistry,
  host: string | undefined,
  serverPath: string | undefined,
) {
  const key = host?.toLowerCase();
  if (key === undefined || serverPath === undefined) return;
  const known = registry.get(repliedServerPathsAtom);
  if (known.get(key) === serverPath) return;
  registry.set(repliedServerPathsAtom, new Map(known).set(key, serverPath));
}

export const recordListServerPaths = (
  _target: unknown,
  value: {
    readonly providers: ReadonlyArray<{
      readonly host: string;
      readonly serverPath?: string | undefined;
    }>;
  },
  registry: AtomRegistry.AtomRegistry,
) =>
  Effect.sync(() => {
    for (const { host, serverPath } of value.providers) record(registry, host, serverPath);
  });

export const recordServerPath = (
  target: { readonly input: { readonly host?: string | undefined } },
  value: { readonly url: string; readonly serverPath?: string | undefined },
  registry: AtomRegistry.AtomRegistry,
) =>
  Effect.sync(() => {
    if (value.serverPath === undefined) return;
    const host =
      target.input.host ?? sourceControlClients.parseChangeRequestUrl(value.url)?.link.host;
    record(registry, host, value.serverPath);
  });
