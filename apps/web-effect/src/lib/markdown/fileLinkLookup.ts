import {
  agentWorkingDirectories,
  needsWorkspaceBasenameLookup,
  pickCaseInsensitiveLinkMatch,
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
      /**
       * The worktrees of the reply's delegates, read only once the agent's own folders miss, so a
       * delegate's file never wins over one where the agent worked.
       */
      readonly delegateWorktrees?: Effect.Effect<ReadonlyArray<string>> | undefined;
    },
  ) {
    const { lookupPath, cwd } = input;
    // A `./` path names its file exactly: never searched for, but an agent's folder can have it.
    const exactPath = lookupPath.replace(/^(?:\.[\\/]+)+/, "");
    if (workspaceLinkLookupQuery(exactPath, cwd) === null) return null;
    const basenameLookup = needsWorkspaceBasenameLookup(lookupPath);
    const literalExists = files
      .pathKinds([resolveWorkspaceFilePath(exactPath, cwd)])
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
    let projectSearches: ReadonlyArray<typeof own> = [];
    // Windows reads paths whatever their case, so once every exact lookup missed.
    const caseInsensitiveMatch = () =>
      pickCaseInsensitiveLinkMatch(lookupPath, own, projectSearches);
    const groups = [
      Effect.succeed(input.agentDirectories),
      ...(input.delegateWorktrees === undefined ? [] : [input.delegateWorktrees]),
    ];
    if (otherRoots.length === 0 && input.agentDirectories.length === 0 && groups.length === 1) {
      return caseInsensitiveMatch();
    }
    // Another project's file never replaces a thread-local file the search missed.
    if (basenameLookup && (yield* literalExists)) return null;
    if (otherRoots.length > 0) {
      projectSearches = yield* Effect.forEach(otherRoots, searchRoot, {
        concurrency: "unbounded",
      });
      const projectMatch = pickProjectLinkMatch(lookupPath, [own, ...projectSearches]);
      if (projectMatch !== null) return projectMatch;
    }
    // An unresolved project lookup falls back to the agent's working directories, then its
    // delegates' worktrees, each group only once the ones before it missed.
    for (const group of groups) {
      const roots = (yield* group).filter((root) => root !== cwd);
      if (roots.length === 0) continue;
      const paths = roots.map((root) => resolveWorkspaceFilePath(exactPath, root));
      const kinds = yield* files.pathKinds(paths);
      const literal = paths.find((_, index) => kinds[index] === "file");
      if (literal !== undefined) return literal;
      if (!basenameLookup) continue;
      for (const directory of roots.slice(0, AGENT_DIRECTORY_SEARCH_LIMIT)) {
        const { root, entries } = yield* searchRoot(directory);
        const match = pickWorkspaceLinkMatch(lookupPath, root, entries);
        if (match !== null) return resolveWorkspaceFilePath(match, root);
      }
    }
    return caseInsensitiveMatch();
  },
  Effect.orElseSucceed(() => null),
);
