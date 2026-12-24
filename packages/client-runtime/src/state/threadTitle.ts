import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";

const NO_TITLE_ATOM = Atom.make<string | null>(null);

/**
 * A thread's live title, asked of its environment when the shells leave the thread out, as they do
 * for archived and older settled ones. Null until it is known, and for a thread this client cannot
 * reach or that was deleted.
 */
export function createThreadTitleAtoms(input: {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<{ readonly title: string } | null>;
  readonly connectionPhaseAtom: (environmentId: EnvironmentId) => Atom.Atom<string | undefined>;
  readonly threadTitles: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadIds: ReadonlyArray<ThreadId> };
  }) => Atom.Atom<AsyncResult.AsyncResult<Readonly<Record<string, string>>, unknown>>;
}) {
  const family = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key);
    if (ref === null) return NO_TITLE_ATOM;
    // Kept while the environment reconnects, so a row does not lose its title for that time.
    let lookedUp: string | null = null;
    return Atom.make((get): string | null => {
      const shell = get(input.threadShellAtom(ref));
      if (shell !== null) return shell.title.trim() || null;
      if (get(input.connectionPhaseAtom(ref.environmentId)) !== "connected") return lookedUp;
      const titles = get(
        input.threadTitles({
          environmentId: ref.environmentId,
          input: { threadIds: [ref.threadId] },
        }),
      );
      if (AsyncResult.isSuccess(titles)) lookedUp = titles.value[ref.threadId]?.trim() || null;
      return lookedUp;
    }).pipe(Atom.withLabel(`environment-thread-title:${key}`));
  });
  return {
    titleAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? NO_TITLE_ATOM : family(scopedThreadKey(ref)),
  };
}
