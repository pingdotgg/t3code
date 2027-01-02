import { filesOmittedFromViewedRead } from "@t3tools/client-runtime/pull-request-files-viewed";
import type { PullRequestFilesViewedResult } from "@t3tools/contracts/pullRequest";

export interface ViewedPress {
  readonly viewed: boolean;
  readonly version: number;
  /** Completed reads when the write landed: the press yields once a later read completes. */
  readonly awaitingReadAfter: number | undefined;
}

export interface ViewedState {
  readonly key: string;
  readonly presses: Readonly<Record<string, ViewedPress>>;
  readonly error: string | null;
}

/** The pressed states the server's read has not caught up with yet. */
export function viewedOverlay(
  presses: Readonly<Record<string, ViewedPress>>,
  reads: number,
  answer: PullRequestFilesViewedResult | null,
): Record<string, boolean> {
  const omitted = filesOmittedFromViewedRead(answer);
  const overlay: Record<string, boolean> = Object.create(null);
  for (const [path, press] of Object.entries(presses))
    if (
      press.awaitingReadAfter === undefined ||
      press.awaitingReadAfter === reads ||
      (press.viewed && omitted(path))
    )
      overlay[path] = press.viewed;
  return overlay;
}
