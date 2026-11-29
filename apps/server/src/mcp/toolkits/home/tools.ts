import {
  EnvironmentId,
  FleetEnvironmentChat,
  FleetForkBatch,
  FleetForkCancelInput,
  FleetForkRunInput,
  FleetForkStatusInput,
  HomeWatch,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as WorktreeForks from "../../../home/WorktreeForks.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { homeRoutingDependencies } from "../../homeRouting.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    ...homeRoutingDependencies,
  ],
};

const EnvironmentListTool = Tool.make("t3_environment_list", {
  ...shared,
  description:
    "List the environments this thread can act in. Other threads see only their own environment. Home sees every environment the user's desktop app is connected to; relayConnected is false when no desktop window is open to relay calls to them. A top-level chat on a cloud machine sees the user's other cloud chats, each its own environment with its chat's last known title and status (listing never wakes a sleeping one; acting on it does), plus one environment that starts a new chat: t3_thread_launch there with a title and message starts a cloud chat on a fresh machine like this one. Another cloud chat can reply with t3_thread_send to this chat's environment and threadId.",
  success: Schema.Struct({
    currentEnvironmentId: EnvironmentId,
    relayConnected: Schema.Boolean,
    environments: Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        label: Schema.String,
        connected: Schema.Boolean,
        current: Schema.Boolean,
        chat: Schema.optional(FleetEnvironmentChat),
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThreadWatchTool = Tool.make("t3_thread_watch", {
  ...shared,
  description:
    "Home only. Choose which threads wake Home. watch/unwatch one thread (threadId, optional environmentId), or watch_all/unwatch_all for every thread in every environment. Threads Home launches are already watched. A watch ends when its thread is settled or archived. Returns what Home now watches.",
  parameters: Schema.Struct({
    action: Schema.Literals(["watch", "unwatch", "watch_all", "unwatch_all"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
  }),
  success: Schema.Struct({ watchAll: Schema.Boolean, watches: Schema.Array(HomeWatch) }),
}).annotate(Tool.Destructive, false);

const forkTool = {
  ...shared,
  dependencies: [...shared.dependencies, WorktreeForks.WorktreeForks],
};

const ForkRunTool = Tool.make("t3_fork_run", {
  ...forkTool,
  description:
    "On a self-hosted server with worktree forks set up, any thread can use it: each job runs in a throwaway Modal copy of its worktree (cwd, or by default the calling thread's worktree) with its uncommitted changes, size picks one of the server's machine sizes, and logs and outputs always land on this machine, at each job's logsUri and copiedTo. Otherwise, top-level chats on a cloud sandbox machine only, as follows; size is ignored there, since a copy has its machine's size. Runs each job in its own throwaway copy of this machine as it is now: every file, install and build is there, but the T3 server and agents are stopped, so only the job runs. Use it for parallel or disk- and CPU-heavy work (eval replays, test shards, separate builds) instead of worktrees and installs on this machine. For one command whose output you need here, such as a typecheck or a test suite, run `t3 fork-exec -- <command>` in the shell instead: it waits for its copy and prints the command's output and exit code. Nothing a job changes comes back except its logs and outputs: each job's stdout/stderr tails are returned, its full stdout.log and stderr.log are uploaded under logsUri, and each listed output is uploaded to outputsUri plus its path as given (an absolute path without its leading slash), so outputs:[out/report.json] is read with aws s3 cp <outputsUri>out/report.json. Pass copyBack:true to also copy outputs into this machine, under the folder each job's copiedTo names. It answers at once with a batchId and its jobs' states (all queued for a new batch), then starts it: the jobs run after the answer, so always follow with t3_fork_status (with waitSeconds) until state is finished, and end a job that hangs with t3_fork_cancel. Starting briefly pauses this machine; a call made during the pause waits for it. Retrying the same call while its batch runs returns the same batch. A chat can run up to 4 batches at once, so a short job need not wait for a long batch; all of a chat's batches share its limit on copies running at once.",
  parameters: FleetForkRunInput,
  success: FleetForkBatch,
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ForkStatusTool = Tool.make("t3_fork_status", {
  ...forkTool,
  description:
    "Reports a t3_fork_run batch: each job's state, exit code, log tails and outputs. Pass waitSeconds to wait for the batch to finish first; call it again until state is finished. A job still running far longer than it should has likely hung: end it with t3_fork_cancel.",
  parameters: FleetForkStatusInput,
  success: FleetForkBatch,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ForkCancelTool = Tool.make("t3_fork_cancel", {
  ...forkTool,
  description:
    "Cancels jobs of a t3_fork_run batch, by default every unfinished one; pass jobs to name their indexes. A queued job never starts. A running job's copy is thrown away with nothing uploaded, though cancelling one that is copying back may leave partial files under /home/user/fork-results/<batchId>/job-<index> on this machine. Either becomes cancelled, and the batch finishes once no job runs. Cancelling a finished job or batch changes nothing. Answers with the batch like t3_fork_status.",
  parameters: FleetForkCancelInput,
  success: FleetForkBatch,
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

/**
 * How a headless Home reaches this environment over its peer link: the same operations the
 * desktop window relays with `fleet.invoke`. Listed only to peer links; agents never see it.
 */
const FleetInvokeTool = Tool.make("t3_fleet_invoke", {
  ...shared,
  description:
    "For another T3 Code environment's Home only: runs one Home operation here over a full-access peer link.",
  // Decoded in the handler: no agent sees this tool, so its schema stays out of the tool list.
  parameters: Schema.Struct({ actor: Schema.Unknown, request: Schema.Unknown }),
  success: Schema.Struct({ result: Schema.Unknown }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyForPeerLinks);

export const HomeToolkit = Toolkit.make(
  EnvironmentListTool,
  FleetInvokeTool,
  ThreadWatchTool,
  ForkRunTool,
  ForkStatusTool,
  ForkCancelTool,
);
