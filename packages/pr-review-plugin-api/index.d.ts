import type { ComponentType, ReactNode } from "react";

export interface PullRequestCodePosition {
  readonly side: "left" | "right";
  readonly line: number;
}

export interface PullRequestCodePathOptions {
  /** Which revision owns the path, independently of whether a line can be trusted. */
  readonly pathSide: "left" | "right";
}

/** Reads are already bound to the active environment and checkout. */
export type PullRequestRead = (
  input: unknown,
  signal: AbortSignal,
) => Promise<
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: string }
>;

export interface PullRequestFeatureContext {
  readonly scope: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly threadId: string;
  };
  readonly operations: ReadonlyArray<{
    readonly pluginId: string;
    readonly releaseId: string;
    readonly hostApiVersion: string;
    readonly localId: string;
    readonly version: string;
    readonly scope: "project" | "thread";
    readonly access: "read";
    readonly read: PullRequestRead;
  }>;
}

export interface PullRequestCodeRevealResult {
  /** Accepted means the host scheduled the jump. Stale means the review changed or the request was superseded. */
  readonly status: "accepted" | "unavailable" | "invalid-line" | "stale" | "error";
}

export type PullRequestRevisionFile =
  | { readonly status: "ok"; readonly revision: string | null; readonly text: string }
  | { readonly status: "unavailable" | "inactive" | "invalid-path" | "failed" | "too-large" };

export interface PullRequestCodeViewProps {
  /** The exact left-side revision, only when the host knows the displayed comparison base. */
  readonly baseOid?: string | null | undefined;
  /** Available only for a review linked to a thread owned by this environment and project. */
  readonly featureContext?: PullRequestFeatureContext | undefined;
  /** Query the project index, using the linked checkout when available. */
  readonly queryProjectCode?: PullRequestRead | undefined;
  /** Read a loaded changed file. A null revision means the forge did not pin the returned bytes. */
  readonly readRevisionFile: (path: string) => Promise<PullRequestRevisionFile>;
  readonly environmentId: string;
  readonly url: string;
  readonly headOid: string | null;
  readonly commitOid: string | null;
  /** Files visible in the loaded diff, after applying the reviewer's filters. */
  readonly files: ReadonlyArray<{
    readonly path: string;
    /** The displayed path belongs to the left revision for deleted files, otherwise the right. */
    readonly pathSide?: "left" | "right" | undefined;
    readonly changedRanges?:
      | ReadonlyArray<{
          readonly side: "left" | "right";
          readonly startLine: number;
          readonly endLine: number;
        }>
      | undefined;
    readonly additions: number;
    readonly deletions: number;
    readonly unresolvedThreads: number;
  }>;
  readonly hasMoreFiles: boolean;
  readonly reviewThreadsTruncated: boolean;
  /** Reveal a file or hunk line, loading further pages and showing a filtered target as needed. */
  readonly revealLocation: (
    path: string,
    position?: PullRequestCodePosition,
    options?: PullRequestCodePathOptions,
  ) => Promise<PullRequestCodeRevealResult>;
  /** The live host diff, including comments, file navigation, and pagination. */
  readonly children?: ReactNode;
}

export interface PullRequestCodeViewPlugin {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: "1";
  readonly target: "web";
  readonly contributions: ReadonlyArray<{
    readonly localId: string;
    readonly kind: "pull-request.code-view";
    readonly Component: ComponentType<PullRequestCodeViewProps>;
  }>;
  readonly activate?: (onCleanup: (cleanup: () => void) => void) => void;
}
