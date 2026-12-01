import type { ProjectId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SessionCheckout } from "../project/AgentSessionScanner.ts";

export interface PlacementProject {
  readonly id: ProjectId;
  /** Real path. */
  readonly workspaceRoot: string;
}

export interface SessionPlacementInput {
  readonly sessionId: string;
  /** Real path. */
  readonly cwd: string;
  readonly checkout: SessionCheckout | null;
  /** Only projects that are neither archived nor deleted. */
  readonly projects: ReadonlyArray<PlacementProject>;
  /** Registry name, transcript agent name and custom title; any may be null. */
  readonly names: ReadonlyArray<string | null>;
  readonly pairSessionIds: ReadonlySet<string>;
}

export type SessionPlacement =
  | {
      readonly _tag: "Project";
      readonly projectId: ProjectId;
      readonly worktree: { readonly path: string; readonly branch: string | null } | null;
    }
  | { readonly _tag: "Skip"; readonly reason: "pair-session" | "no-project" };

// dp names a supervisor/driver pair's sessions with these suffixes; not every pair has a record.
const PAIR_NAME_PATTERN = /-(drv|driver|sup|super|supervisor)$/;
const SESSION_ID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const trimSlashes = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
const isWithin = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/**
 * The deepest existing project holding the session, preferring its repository's project over a
 * folder that merely contains the checkout. A thread runs from its project root or worktree, not
 * the session's cwd; that works because Claude finds a session by id from any cwd and keeps
 * appending to the transcript filed under the cwd it started in.
 */
export function placeSession(input: SessionPlacementInput): SessionPlacement {
  if (
    input.pairSessionIds.has(input.sessionId) ||
    input.names.some((name) => name !== null && PAIR_NAME_PATTERN.test(name.trim()))
  ) {
    return { _tag: "Skip", reason: "pair-session" };
  }
  const cwd = trimSlashes(input.cwd);
  const deepestHolding = (path: string, within: string | null = null) => {
    let found: PlacementProject | undefined;
    let foundRoot = "";
    for (const project of input.projects) {
      const root = trimSlashes(project.workspaceRoot);
      if (!isWithin(path, root) || (within !== null && !isWithin(root, within))) continue;
      if (found === undefined || root.length > foundRoot.length) {
        found = project;
        foundRoot = root;
      }
    }
    return found;
  };
  const placed = (project: PlacementProject, worktree: SessionCheckout["worktree"]) =>
    ({ _tag: "Project", projectId: project.id, worktree }) as const;

  const { checkout } = input;
  if (checkout !== null) {
    const checkoutRoot = trimSlashes(checkout.checkoutRoot);
    if (isWithin(cwd, checkoutRoot)) {
      // A project opened at the worktree itself runs there without a separate worktree.
      const own = deepestHolding(cwd, checkoutRoot);
      if (own !== undefined) return placed(own, null);
      const inMainCheckout = trimSlashes(checkout.mainCheckout) + cwd.slice(checkoutRoot.length);
      const repository = deepestHolding(inMainCheckout);
      if (repository !== undefined) return placed(repository, checkout.worktree);
    }
  }
  const holding = deepestHolding(cwd);
  return holding === undefined ? { _tag: "Skip", reason: "no-project" } : placed(holding, null);
}

/** Session ids anywhere in a dp pair record, whatever fields hold them. */
export const pairSessionIdsIn = (recordText: string): ReadonlyArray<string> =>
  [...recordText.matchAll(SESSION_ID_PATTERN)].map((match) => match[0].toLowerCase());

const decodeOrigin = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      entrypoint: Schema.optional(Schema.String),
      cwd: Schema.optional(Schema.String),
    }),
  ),
);

/** The entrypoint and cwd of the first complete record that names an entrypoint. */
export function transcriptOrigin(
  bytes: Uint8Array,
): { readonly entrypoint: string; readonly cwd: string | null } | null {
  const decoder = new TextDecoder();
  let start = 0;
  for (let end = bytes.indexOf(0x0a); end !== -1; end = bytes.indexOf(0x0a, start)) {
    const record = Option.getOrUndefined(decodeOrigin(decoder.decode(bytes.subarray(start, end))));
    start = end + 1;
    if (record?.entrypoint !== undefined) {
      return { entrypoint: record.entrypoint, cwd: record.cwd ?? null };
    }
  }
  return null;
}
