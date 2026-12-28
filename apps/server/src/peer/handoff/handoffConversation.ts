import { CommandId, type ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHandoff,
} from "@t3tools/contracts/orchestrationV2";
import { type OrchestratorMcpImportedMessage } from "@t3tools/contracts/orchestratorMcp";
import { type Project } from "@t3tools/contracts/project";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { importableContext } from "../../orchestration-v2/importedHistory.ts";
import type * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import type * as TaskFolders from "../../workspace/TaskFolders.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import * as HandoffGit from "./HandoffGit.ts";

export const STILL_FENCED =
  "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on.";

export const SUBAGENTS_STILL_WORK =
  "Background subagents are still working in this thread. Move it once they finish, or stop them and move it: it brings their reports and, where it can, the files they changed so far.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

const MAX_SUBAGENTS_CARRIED = 500;
const MAX_SUBAGENT_REPORT_CHARS = 8_000;
const MAX_SUBAGENT_REPORTS_CHARS = 150_000;
const MAX_SUBAGENT_LISTING_CHARS = 190_000;

type HandoffState = OrchestrationV2ThreadHandoff["state"];

export const threadNotFoundError = () =>
  new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

/** Dispatches `thread.handoff.update` with compare-and-swap on the expected state. */
export const setThreadHandoffState = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
  expected: HandoffState | null,
  handoff: OrchestrationV2ThreadHandoff | null,
  step: string,
  /** The move a clear ends, so clearing a later one is its own command. */
  clearing?: string,
  acceptRequestId?: TurnItemId,
) =>
  threads
    .dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make(
        `command:handoff:${threadId}:${handoff?.handoffId ?? clearing ?? "clear"}:${step}`,
      ),
      threadId,
      expected,
      handoff,
      ...(acceptRequestId === undefined ? {} : { acceptRequestId }),
    })
    .pipe(
      Effect.asVoid,
      Effect.mapError(
        (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
      ),
    );

/** Background subagents outlive their turn and still change the checkout a move would pack. */
export const subagentsStillWork = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
) =>
  threads.getThreadShell(threadId).pipe(
    Effect.map(
      (shell) => shell?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false,
    ),
    Effect.orElseSucceed(() => false),
  );

/** A branch name there for a subagent's work, distinct per move and per subagent checkout. */
const movedBranch = (handoffId: string, index: number, from: string | null) => {
  const slug = (from ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${HandoffGit.MOVED_BRANCH_PREFIX}${handoffId.slice(0, 8)}/${index + 1}-${slug || "subagent"}`;
};

const checkoutReport = (moved: HandoffGit.HandoffExtra | undefined) => {
  if (moved === undefined) return undefined;
  if (moved.pushedCommit) return `Its work is on the remote at commit ${moved.pushedCommit}.`;
  if (moved.left) return `The work in its own checkout stayed on that machine. ${moved.left}`;
  if (moved.commit === null) return undefined;
  const where = `The work from its own checkout is here as the branch ${moved.branch}`;
  if (moved.separateIndex) {
    return `${where}. Its last commit holds the working tree and its parent holds the staged version.`;
  }
  return moved.uncommitted
    ? `${where}, whose last commit holds what was uncommitted when the thread moved.`
    : `${where}.`;
};

// History selection keeps or drops whole messages. Keep the branch inventory newest
// and split on report boundaries so long reports cannot crowd out every other one.
const reportMessages = (summary: string, sections: ReadonlyArray<string>) => {
  const reports = [summary];
  let bytes = Buffer.byteLength(JSON.stringify(summary));
  for (const section of sections) {
    const size = Buffer.byteLength(JSON.stringify(section)) + 4;
    if (bytes + size > 12_000) {
      reports.push(section);
      bytes = size;
    } else {
      reports[reports.length - 1] += `\n\n${section}`;
      bytes += size;
    }
  }
  return reports;
};

/** The thread's subagents, newest last, each with the thread it ran in. */
export const subagentsOf = Effect.fn("ThreadHandoff.subagentsOf")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const { subagents } = yield* threads
    .getThreadRecords(threadId, ["subagents"])
    .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
  const listed = yield* Effect.forEach(
    subagents.slice(-MAX_SUBAGENTS_CARRIED),
    (subagent) =>
      (subagent.childThreadId === null
        ? Effect.undefined
        : threads
            .getThreadRecords(subagent.childThreadId, subagent.result?.trim() ? [] : ["messages"], {
              messageRoles: ["assistant"],
              recentMessageLimit: 1,
            })
            .pipe(Effect.orElseSucceed(() => undefined))
      ).pipe(
        Effect.map((records) => ({
          subagent,
          child: records?.thread,
          last: records?.messages?.at(-1)?.text.trim().slice(0, MAX_SUBAGENT_REPORT_CHARS),
        })),
      ),
    { concurrency: 8 },
  );
  return { listed, unlisted: subagents.length - listed.length };
});

export type SubagentsSnapshot = Effect.Success<ReturnType<typeof subagentsOf>>;

/**
 * What the thread's subagents were asked and last reported, and where the work from their
 * own checkouts is now. They stay here, and the agent that continues there cannot ask this
 * machine for them.
 */
export const subagentReports = (
  { listed, unlisted }: SubagentsSnapshot,
  extras: ReadonlyArray<HandoffGit.HandoffExtra>,
) => {
  if (listed.length === 0 && extras.length === 0) return [];
  const work = new Map(extras.map((extra) => [extra.cwd, extra]));
  let budget = MAX_SUBAGENT_REPORTS_CHARS;
  let listing = 0;
  let unfit = 0;
  const sections: Array<string> = [];
  // Newest first: when there are too many to carry in full, the older ones keep one line.
  for (const { subagent, child, last } of listed.toReversed()) {
    const moved = child?.worktreePath == null ? undefined : work.get(child.worktreePath);
    const heading = `${(subagent.title ?? child?.title ?? "Subagent").slice(0, 200)} (${subagent.status})`;
    const where = checkoutReport(moved);
    const task = subagent.prompt.trim();
    const said =
      subagent.result?.trim() || last || subagent.progress?.trim() || "It reported nothing.";
    const section =
      budget > 0
        ? [
            `## ${heading}`,
            `Task: ${task.slice(0, 2_000)}`,
            ...(where === undefined ? [] : [where]),
            said.slice(0, MAX_SUBAGENT_REPORT_CHARS),
          ].join("\n\n")
        : [`- ${heading}`, `Task: ${task.slice(0, 100)}`, `Report: ${said.slice(0, 160)}`, where]
            .filter(Boolean)
            .join(" ")
            .replace(/\s+/g, " ");
    if (listing + section.length > MAX_SUBAGENT_LISTING_CHARS) {
      unfit++;
      continue;
    }
    budget -= section.length;
    listing += section.length + 2;
    sections.push(section);
  }
  const branches = extras.flatMap((extra) =>
    extra.commit === null ? [] : [extra.branch + (extra.lfs ? " (Git LFS pointers)" : "")],
  );
  const missing = extras.flatMap((extra) =>
    extra.cwd === undefined && extra.left ? [`${extra.branch} stayed behind. ${extra.left}`] : [],
  );
  const names = branches.join(", ");
  const summary = [
    "Subagents this thread started before it moved stayed on the source machine. Their reports are in the imported conversation.",
    ...(names
      ? [
          names.length <= 4_000
            ? `Branches carried by this move: ${names}.`
            : `This move carried ${branches.length} branches. List them with git branch --list 't3code/moved/*'.`,
        ]
      : []),
    ...(missing.length
      ? [`${missing.length} previously carried branches did not move this time.`]
      : []),
    ...(unlisted + unfit > 0 ? [`${unlisted + unfit} earlier subagents are not listed.`] : []),
  ].join("\n\n");
  const inventory = names.length > 4_000 ? branches.map((branch) => `- ${branch}`) : [];
  return reportMessages(summary, [...sections, ...missing, ...inventory]);
};

export const collectSubagentCheckouts = (
  thread: Pick<OrchestrationV2AppThread, "movedSubagentBranches">,
  subagents: SubagentsSnapshot,
  handoffId: string,
  cwd: string | undefined,
): ReadonlyArray<Pick<HandoffGit.HandoffExtra, "branch" | "cwd">> => {
  const checkouts = new Map<string, string>();
  for (const { child } of subagents.listed.toReversed()) {
    if (
      child?.worktreePath != null &&
      child.worktreePath !== cwd &&
      !checkouts.has(child.worktreePath)
    ) {
      checkouts.set(child.worktreePath, movedBranch(handoffId, checkouts.size, child.branch));
    }
  }
  return [
    ...(thread.movedSubagentBranches ?? []).map((branch) => ({ branch })),
    ...[...checkouts].map(([checkoutCwd, branch]) => ({ cwd: checkoutCwd, branch })),
  ];
};

export const collectTrackedFoldersForThread = Effect.fn(
  "ThreadHandoff.collectTrackedFoldersForThread",
)(function* (input: {
  readonly thread: Pick<OrchestrationV2AppThread, "worktreePath">;
  readonly project: Pick<Project, "workspaceRoot" | "trackedFolders"> | undefined;
  readonly cwd: string | undefined;
  readonly skip?: boolean | undefined;
  readonly taskFolders: TaskFolders.TaskFolders["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  if (input.skip) return [] as const;
  const taskFolder =
    input.thread.worktreePath === null
      ? null
      : yield* input.taskFolders
          .find(input.thread.worktreePath)
          .pipe(
            Effect.mapError(
              (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
            ),
          );
  if (taskFolder !== null) {
    return taskFolder.repositories.map(({ worktreePath, name }) => ({
      path: worktreePath,
      name,
    }));
  }
  if (input.project !== undefined && input.cwd === input.project.workspaceRoot) {
    return yield* projectFolders({
      workspaceRoot: input.project.workspaceRoot,
      trackedFolders: input.project.trackedFolders ?? [],
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, input.fileSystem),
      Effect.provideService(Path.Path, input.path),
    );
  }
  return [] as const;
});

/** The conversation the thread shows: with what a fork inherits, without what was rewound. */
const shownMessages = Effect.fn("ThreadHandoff.shownMessages")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const newestFirst: Array<OrchestratorMcpImportedMessage> = [];
  let beforePosition = Number.POSITIVE_INFINITY;
  while (newestFirst.length < 2_000) {
    const page = yield* threads.getTimelinePage(threadId, {
      view: "messages",
      beforePosition,
      limit: 2_000,
    });
    for (const { item } of page.items.toReversed()) {
      if (
        (item.type !== "user_message" && item.type !== "assistant_message") ||
        (item.type === "assistant_message" && item.streaming) ||
        item.text.trim() === ""
      )
        continue;
      const context = item.type === "user_message" ? importableContext(item.context) : undefined;
      newestFirst.push({
        role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
        text: item.text.slice(0, 200_000),
        createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
        ...(context ? { context } : {}),
      });
    }
    if (!page.hasEarlier) break;
    beforePosition = page.items[0]!.position;
  }
  return newestFirst;
});

/** Picks the messages a move carries. Without context, its room goes to older messages. */
export const readHandoffConversation = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
  reports: ReadonlyArray<string>,
) =>
  shownMessages(threads, threadId).pipe(
    Effect.zipWith(DateTime.now, (items, now) => (withContext: boolean) => {
      const chunks: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
        role: "assistant",
        text,
        createdAt: DateTime.formatIso(now),
      }));
      const sizeOf = (message: OrchestratorMcpImportedMessage) =>
        Buffer.byteLength(JSON.stringify(message)) + 1;
      let room = 4 * 1024 * 1024 - chunks.reduce((sum, message) => sum + sizeOf(message), 0);
      // Newest first, so recent context outlasts old messages. The cap keeps it from
      // taking the whole conversation's place.
      let contextRoom = 2 * 1024 * 1024;
      const messages: Array<OrchestratorMcpImportedMessage> = [];
      for (const item of items) {
        if (messages.length + chunks.length === 2_000) break;
        const { context, ...textOnly } = item;
        const textBytes = sizeOf(textOnly);
        if (textBytes > room) break;
        room -= textBytes;
        const contextBytes = context === undefined ? 0 : sizeOf(item) - textBytes;
        if (!withContext || contextBytes > Math.min(room, contextRoom)) {
          messages.push(textOnly);
          continue;
        }
        room -= contextBytes;
        contextRoom -= contextBytes;
        messages.push(item);
      }
      if (chunks.length > 0) {
        // Both import budgets favor recent messages. Keep the last exchange after the reports.
        const user = messages.findIndex((message) => message.role === "user");
        const assistant = messages.findIndex((message) => message.role === "assistant");
        messages.splice(Math.max(user, assistant) + 1, 0, ...chunks);
      }
      return messages.reverse();
    }),
    Effect.mapError(
      (cause) =>
        new ThreadHandoffError({
          reason: "failed",
          message: "The conversation could not be read.",
          cause,
        }),
    ),
  );

export const formatLfsNotice = (
  packedLfs: boolean | undefined,
  extras: ReadonlyArray<HandoffGit.HandoffExtra>,
): string =>
  packedLfs
    ? `Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
    : extras.some((extra) => extra.commit !== null && extra.lfs)
      ? `Some moved subagent branches contain Git LFS pointers. ${LFS_DOWNLOAD_GUIDANCE}`
      : "";
