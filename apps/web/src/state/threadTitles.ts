import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { useQuietThreadShellSelector } from "./entities";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuerySelector } from "./query";

type ThreadTitleLookup =
  | { readonly status: "found"; readonly title: string }
  | { readonly status: "missing" }
  | { readonly status: "unknown" };

const MISSING_THREAD_TITLE = Symbol("missing-thread-title");
const UNKNOWN_THREAD_TITLE = Symbol("unknown-thread-title");

const selectShellTitle = (shell: { readonly title: string } | null) =>
  shell === null ? null : shell.title.trim();

const NO_ENVIRONMENT = Atom.make(null);

/**
 * Resolves a thread's title from loaded shells or via its environment's `threadTitles` lookup,
 * distinguishing a confirmed deleted thread (`missing`) from an unreachable or pending lookup.
 */
export function useThreadTitleLookup(
  ref: ScopedThreadRef | null,
  environmentId: EnvironmentId,
): ThreadTitleLookup {
  const shellTitle = useQuietThreadShellSelector(ref, selectShellTitle);
  const remote = ref !== null && ref.environmentId !== environmentId;
  const connected = useAtomValue(
    remote ? environmentPresentations.presentationAtom(ref.environmentId) : NO_ENVIRONMENT,
    (environment) => !remote || environment?.connection.phase === "connected",
  );
  const queried = useEnvironmentQuerySelector(
    ref !== null && shellTitle === null && connected
      ? orchestrationEnvironment.threadTitles({
          environmentId: ref.environmentId,
          input: { threadIds: [ref.threadId] },
        })
      : null,
    (result): string | typeof MISSING_THREAD_TITLE | typeof UNKNOWN_THREAD_TITLE => {
      if (ref === null || !AsyncResult.isSuccess(result)) return UNKNOWN_THREAD_TITLE;
      if (Object.hasOwn(result.value, ref.threadId)) {
        return result.value[ref.threadId]?.trim() ?? "";
      }
      return result.waiting ? UNKNOWN_THREAD_TITLE : MISSING_THREAD_TITLE;
    },
  );
  if (ref === null) return { status: "unknown" };
  if (shellTitle !== null) return { status: "found", title: shellTitle };
  if (queried === MISSING_THREAD_TITLE) return { status: "missing" };
  if (typeof queried === "string") return { status: "found", title: queried };
  return { status: "unknown" };
}

export function threadTitleFromLookup(lookup: ThreadTitleLookup): string | null {
  return lookup.status === "found" && lookup.title.length > 0 ? lookup.title : null;
}

/**
 * A thread's title, asked of its environment when the shells leave the thread out, as they do for
 * archived, older settled and idle child threads. Null until it is known, and for a thread this
 * client cannot reach or that was deleted. `environmentId` is the one the title is shown in.
 */
export function useThreadTitle(
  ref: ScopedThreadRef | null,
  environmentId: EnvironmentId,
): string | null {
  return threadTitleFromLookup(useThreadTitleLookup(ref, environmentId));
}
