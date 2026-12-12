import {
  isActionableParallelWork,
  type EnvironmentId,
  type ParallelWorkPath,
  type ParallelWorkWarning,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

export interface ParallelWorkCard {
  readonly key: string;
  /** Changes when the collision does, so a dismissed card returns if it gets worse or moves. */
  readonly dismissKey: string;
  readonly level: ParallelWorkWarning["level"];
  readonly repositoryLabel: string;
  /** One live thread per checkout, the most recently updated. */
  readonly left: EnvironmentThreadShell;
  readonly right: EnvironmentThreadShell;
  readonly paths: ReadonlyArray<ParallelWorkPath>;
}

const isLive = (shell: EnvironmentThreadShell) =>
  shell.deletedAt === null && shell.archivedAt === null && shell.settledAt === null;

/**
 * Sidebar cards for collisions that need a decision. A side whose threads all settled, archived
 * or left the list has finished, so its card clears before the server compares again.
 */
export function parallelWorkCards(input: {
  readonly environmentId: EnvironmentId;
  readonly warnings: ReadonlyArray<ParallelWorkWarning>;
  readonly shellByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly dismissed: ReadonlySet<string>;
}): ReadonlyArray<ParallelWorkCard> {
  const liveThread = (side: ParallelWorkWarning["sides"][number]) =>
    side.threads
      .map((thread) => input.shellByKey.get(`${input.environmentId}:${thread.threadId}`))
      .filter((shell): shell is EnvironmentThreadShell => shell !== undefined && isLive(shell))
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const cards: ParallelWorkCard[] = [];
  const seen = new Set<string>();
  for (const warning of input.warnings) {
    if (!isActionableParallelWork(warning) || seen.has(warning.key)) continue;
    const left = liveThread(warning.sides[0]);
    const right = liveThread(warning.sides[1]);
    if (left === undefined || right === undefined) continue;
    const paths = warning.paths.filter((path) => path.level !== "shared_path");
    const dismissKey = `${warning.key}:${warning.level}:${paths.map((path) => path.path).join("|")}`;
    if (input.dismissed.has(dismissKey)) continue;
    seen.add(warning.key);
    cards.push({
      key: `parallel-work:${warning.key}`,
      dismissKey,
      level: warning.level,
      repositoryLabel: warning.repositoryLabel,
      left,
      right,
      paths,
    });
  }
  return cards;
}
