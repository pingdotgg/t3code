import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

type ThreadRef = Pick<EnvironmentThreadShell, "environmentId" | "id">;

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.environmentId === b.environmentId && a.id === b.id;
}

function isEligibleNextThread(
  thread: EnvironmentThreadShell,
  input: {
    readonly current: ThreadRef;
    readonly exclude: ReadonlyArray<ThreadRef>;
    readonly now: string;
  },
): boolean {
  if (sameThread(thread, input.current)) return false;
  if (input.exclude.some((ref) => sameThread(thread, ref))) return false;
  if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  return !effectiveSnoozed(thread, { now: input.now });
}

/**
 * The thread after `current` in list order that is not settled or snoozed,
 * matching the web sidebar's forward navigation after a settle or send.
 * Settling wraps to the top of the list; sending stops at the end.
 */
export function planNextUnsettledThread(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly current: ThreadRef;
  readonly now: string;
  readonly wrap: boolean;
  readonly exclude?: ReadonlyArray<ThreadRef>;
}): EnvironmentThreadShell | null {
  const currentIndex = input.threads.findIndex((thread) => sameThread(thread, input.current));
  if (currentIndex === -1) return null;
  const exclude = input.exclude ?? [];
  const ordered = input.wrap
    ? [...input.threads.slice(currentIndex + 1), ...input.threads.slice(0, currentIndex)]
    : input.threads.slice(currentIndex + 1);
  return ordered.find((thread) => isEligibleNextThread(thread, { ...input, exclude })) ?? null;
}
