import {
  agentWorkingDirectories,
  needsWorkspaceBasenameLookup,
  pickProjectLinkMatch,
  pickWorkspaceLinkMatch,
  WORKSPACE_BASENAME_LOOKUP_LIMIT,
  workspaceLinkLookupQuery,
  type WorkspaceEntryCandidate,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";

import type { TimelineItem } from "../../model.ts";
import type { FilesApi } from "../../services/FilesApi.ts";

type Files = Pick<FilesApi["Service"], "searchEntries" | "pathKinds">;

const AGENT_DIRECTORY_SEARCH_LIMIT = 4;

/**
 * apps/web's agentDirectories for a reply: the folders the commands above it `cd`-ed into, the
 * latest first. A reply cites paths relative to where the agent worked.
 */
export const replyWorkingDirectories = (
  items: ReadonlyArray<TimelineItem>,
  replyId: string,
  workspaceRoot: string,
): ReadonlyArray<string> =>
  agentWorkingDirectories(
    items.map((item) => ({
      sourceThreadId: "",
      sourceItemId: item.id,
      item:
        item._tag === "CommandExecution"
          ? { type: "command_execution", input: item.input }
          : { type: item._tag },
    })),
    { sourceThreadId: "", sourceItemId: replyId },
    workspaceRoot,
  );

/**
 * apps/web ChatMarkdown's findWorkspaceFileMatch: the file a relative chat link names when it is
 * not where the link says. The thread's folder is searched first, then the environment's other
 * projects, then the folders the agent changed into. Null opens the link as written.
 */
export const findChatFileLink = Effect.fn("findChatFileLink")(
  function* (
    files: Files,
    input: {
      /** The link as written, relative. */
      readonly lookupPath: string;
      readonly cwd: string;
      readonly projectRoots: ReadonlyArray<string>;
      readonly agentDirectories: ReadonlyArray<string>;
    },
  ) {
    const { lookupPath, cwd } = input;
    const query = workspaceLinkLookupQuery(lookupPath, cwd);
    if (query === null) return null;
    const basenameLookup = needsWorkspaceBasenameLookup(lookupPath);
    const literalExists = files
      .pathKinds([resolveWorkspaceFilePath(lookupPath, cwd)])
      .pipe(Effect.map(([kind]) => kind !== null && kind !== undefined));
    // Search can be truncated or still scanning, so it cannot rule out the literal path. A path
    // with a folder opens as written whenever it exists.
    if (!basenameLookup && (yield* literalExists)) return null;
    const searchRoot = (root: string) => {
      const rootQuery = workspaceLinkLookupQuery(lookupPath, root);
      if (rootQuery === null) return Effect.succeed({ root, entries: [] });
      return files
        .searchEntries({
          cwd: root,
          query: rootQuery,
          kind: "file",
          limit: WORKSPACE_BASENAME_LOOKUP_LIMIT,
        })
        .pipe(
          Effect.map(({ entries }): ReadonlyArray<WorkspaceEntryCandidate> =>
            entries.map((entry) => ({ path: entry.path, kind: entry.kind })),
          ),
          Effect.orElseSucceed((): ReadonlyArray<WorkspaceEntryCandidate> => []),
          Effect.map((entries) => ({ root, entries })),
        );
    };
    const own = yield* searchRoot(cwd);
    const ownMatch = pickWorkspaceLinkMatch(lookupPath, cwd, own.entries);
    if (ownMatch !== null) return ownMatch;
    const otherRoots = input.projectRoots.filter((root) => root !== cwd);
    const agentRoots = input.agentDirectories.filter((root) => root !== cwd);
    if (otherRoots.length === 0 && agentRoots.length === 0) return null;
    // Another project's file never replaces a thread-local file the search missed.
    if (basenameLookup && (yield* literalExists)) return null;
    const projectSearches = yield* Effect.forEach(otherRoots, searchRoot, {
      concurrency: "unbounded",
    });
    const projectMatch = pickProjectLinkMatch(lookupPath, [own, ...projectSearches]);
    if (projectMatch !== null || agentRoots.length === 0) return projectMatch;
    // An unresolved project lookup falls back to the agent's working directories.
    const agentPaths = agentRoots.map((root) => resolveWorkspaceFilePath(lookupPath, root));
    const kinds = yield* files.pathKinds(agentPaths);
    const literal = agentPaths.find((_, index) => kinds[index] === "file");
    if (literal !== undefined || !basenameLookup) return literal ?? null;
    for (const directory of agentRoots.slice(0, AGENT_DIRECTORY_SEARCH_LIMIT)) {
      const { root, entries } = yield* searchRoot(directory);
      const match = pickWorkspaceLinkMatch(lookupPath, root, entries);
      if (match !== null) return resolveWorkspaceFilePath(match, root);
    }
    return null;
  },
  Effect.orElseSucceed(() => null),
);
