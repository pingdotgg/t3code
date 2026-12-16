// A walled thread (fork/botTools.ts) sends no forge write to a linked machine: that machine may be signed in to another
// GitHub or Forgejo account, so a merge, review or comment there would act through credentials the thread doesn't hold
// here. The same call here is as before.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as GitManager from "../git/GitManager.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { IssuesToolkit } from "../mcp/toolkits/issues/tools.ts";
import * as PullRequestsHandlers from "../mcp/toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "../mcp/toolkits/pullRequests/tools.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { onlyMcpServers } from "./botTools.ts";

const walls = onlyMcpServers(
  { mcpServers: { github: { enabled: true }, mail: { enabled: true } } } as never,
  ["github"],
);

/**
 * A forge tool called from a thread with these switches, here or on `environmentId`: "forwarded" when it went to the
 * linked machine, the refusal's code, or "here" when it ran (or failed) in this environment's own handler.
 */
const callFrom = (
  toolOverrides: ThreadToolOverrides | undefined,
  name: "pull_request_merge" | "pull_request_respond",
  args: object,
  environmentId?: string,
) => {
  const forwarded: Array<string> = [];
  const layer = McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env"),
          requestNamespace: "provider:bot",
          thread: {
            threadId: ThreadId.make("thread:bot"),
            providerSessionId: "provider:bot",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration", "pull-requests"] as const),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), toolOverrides }),
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({
          call: (_scope, tool) =>
            Effect.sync(() => {
              forwarded.push(tool.name);
              return {};
            }) as never,
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({}),
        Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
        Layer.mock(PullRequestWatchService.PullRequestWatchService)({}),
        Layer.mock(PullRequestService.PullRequestService)({}),
        Layer.mock(GitManager.GitManager)({}),
        Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({ managedPolicy: undefined }),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
  // Typed as run: the tools declare services a call here never reaches, and one reached unprovided dies, here.
  const handled = Effect.flatMap(PullRequestsToolkit, (tools) =>
    tools.handle(name, {
      ...args,
      ...(environmentId === undefined ? {} : { environmentId }),
    } as never),
  ) as unknown as Effect.Effect<Stream.Stream<{ readonly result: unknown }, Error>, Error>;
  return handled.pipe(
    Effect.flatMap((stream) => Stream.runCollect(stream)),
    Effect.map(
      (results) => (results.at(-1)?.result as { readonly code?: string } | undefined)?.code,
    ),
    // A tool that fails rather than returning its failure gives the refusal this way.
    Effect.catch((error) => Effect.succeed((error as { readonly code?: string }).code)),
    Effect.catchCause(() => Effect.undefined),
    Effect.map((code) =>
      forwarded.length > 0
        ? `forwarded ${forwarded.join()}`
        : code === "capability_denied"
          ? code
          : "here",
    ),
    Effect.provide(layer),
  );
};

const calls = [
  ["pull_request_merge", { number: 7, repository: "acme/app", expectedHeadSha: "abc123" }],
  ["pull_request_respond", { number: 7, repository: "acme/app", body: "Looks good." }],
] as const;

it.effect("a walled thread's forge write isn't sent to a linked machine", () =>
  Effect.gen(function* () {
    for (const [name, args] of calls) {
      assert.strictEqual(
        yield* callFrom(walls, name, args, "env-other"),
        "capability_denied",
        name,
      );
      // A thread without a wall sends it as before.
      assert.strictEqual(
        yield* callFrom(undefined, name, args, "env-other"),
        `forwarded ${name}`,
        name,
      );
      // Here, the walled thread's call goes to the tool as before.
      assert.strictEqual(yield* callFrom(walls, name, args), "here", name);
    }
  }),
);

it("the issue tools take no linked machine, so none of them is sent to one", () => {
  for (const [name, tool] of Object.entries(IssuesToolkit.tools)) {
    const fields = (tool.parametersSchema as { readonly fields?: Record<string, unknown> }).fields;
    assert.notProperty(fields ?? {}, "environmentId", name);
  }
});
