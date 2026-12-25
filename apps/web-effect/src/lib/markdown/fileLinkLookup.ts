import {
  agentGitDirectories,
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

const commandSources = (items: ReadonlyArray<TimelineItem>) =>
  items.map((item) => ({
    sourceThreadId: "",
    sourceItemId: item.id,
    item:
      item._tag === "CommandExecution"
        ? { type: "command_execution", input: item.input }
        : { type: item._tag },
  }));

/**
 * apps/web's agentDirectories for a reply: the folders the commands above it `cd`-ed into, the
 * latest first, and apart from them the folders `git -C` named. A reply cites paths relative to
 * where the agent worked.
 */
export const replyDirectories = (
  items: ReadonlyArray<TimelineItem>,
  replyId: string,
  workspaceRoot: string,
): {
  readonly agentDirectories: ReadonlyArray<string>;
  readonly gitDirectories: ReadonlyArray<string>;
} => {
  const sources = commandSources(items);
  const reply = { sourceThreadId: "", sourceItemId: replyId };
  const agentDirectories = agentWorkingDirectories(sources, reply, workspaceRoot);
  return {
    agentDirectories,
    gitDirectories: agentGitDirectories(sources, reply, workspaceRoot, [
      workspaceRoot,
      ...agentDirectories,
    ]),
  };
};

/**
 * apps/web ChatMarkdown's findWorkspaceFileMatch: the file a relative chat link names when it is
 * not where the link says. The thread's folder is searched first, then the environment's other
 * projects, then the folders the agent changed into, and only once the thread's folder has no
 * file for it under any case, the folders `git -C` named. Null opens the link as written.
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
      /**
       * Where `git -C` ran without the shell moving: a Windows host finds a file there under any
       * case, so a hit says nothing about the link's spelling and the workspace's own file wins.
       */
      readonly gitDirectories?: ReadonlyArray<string> | undefined;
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
    const findIn = Effect.fnUntraced(function* (directories: ReadonlyArray<string>) {
      const roots = directories.filter((root) => root !== cwd);
      if (roots.length === 0) return null;
      const paths = roots.map((root) => resolveWorkspaceFilePath(exactPath, root));
      const kinds = yield* files.pathKinds(paths);
      const literal = paths.find((_, index) => kinds[index] === "file");
      if (literal !== undefined) return literal;
      if (!basenameLookup) return null;
      for (const directory of roots.slice(0, AGENT_DIRECTORY_SEARCH_LIMIT)) {
        const { root, entries } = yield* searchRoot(directory);
        const match = pickWorkspaceLinkMatch(lookupPath, root, entries);
        if (match !== null) return resolveWorkspaceFilePath(match, root);
      }
      return null;
    });
    const lastResort = Effect.suspend(() => {
      const match = caseInsensitiveMatch();
      return match !== null || input.gitDirectories === undefined
        ? Effect.succeed(match)
        : findIn(input.gitDirectories);
    });
    if (otherRoots.length === 0 && input.agentDirectories.length === 0 && groups.length === 1) {
      return yield* lastResort;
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
      const match = yield* findIn(yield* group);
      if (match !== null) return match;
    }
    return yield* lastResort;
  },
  Effect.orElseSucceed(() => null),
);
