// An agent step's `mcpServers` (fork/botTools.ts) sets a thread's tools. A linked machine is told them only when it
// says it applies them (`launchToolScope`): started anyway, the thread would get every server that machine has, and
// an older machine may drop a field it doesn't know.
import { EnvironmentId, ExecutionEnvironmentCapabilities, PeerLinkError } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";

const peer = (capabilities: { readonly launchToolScope?: boolean } | "unreachable") => {
  const calls: Array<{ readonly tool: string; readonly arguments: Record<string, unknown> }> = [];
  const answers: Record<string, unknown> = {
    t3_project_list: { projects: [{ id: "p-b", workspaceRoot: "/work/app" }], nextCursor: null },
    t3_thread_launch_scoped: { threadId: "thread-b", projectId: "p-b", runId: "turn-1" },
  };
  const layer = Layer.merge(
    Layer.succeed(
      PeerMcpClient.PeerMcpClient,
      PeerMcpClient.PeerMcpClient.of({
        call: (input) =>
          Effect.sync(() => {
            calls.push({ tool: input.tool, arguments: input.arguments });
            return answers[input.tool] as never;
          }),
      }),
    ),
    Layer.mock(PeerLinks.PeerLinks)({
      enabled: Effect.succeed(true),
      resolve: () =>
        capabilities === "unreachable"
          ? Effect.fail(
              new PeerLinkError({
                reason: "unreachable",
                message: "No address answered.",
              }) as never,
            )
          : Effect.succeed({
              capabilities: { repositoryIdentity: false, ...capabilities },
            } as never),
    }),
  );
  return { calls, layer };
};

const start = ({ layer }: ReturnType<typeof peer>) =>
  Effect.provide(
    Effect.flatMap(WorkflowAgentLinks.make, (links) =>
      links.start(
        {
          key: "run-1/thread/0",
          origin: { runId: "run-1", workflow: "bot", step: "thread" },
          title: "@docs: audit",
          prompt: "Open.",
          outputSchema: undefined,
          model: undefined,
          project: "/work/app",
          environment: "env-b",
          thread: undefined,
          launch: { mcpServers: ["github"] },
        },
        "env-b",
        "workflow:k",
        EnvironmentId.make("env-a"),
      ),
    ),
    layer,
  );

it.effect(
  "a launch naming its MCP servers is refused on a linked machine without launchToolScope, and nothing starts there",
  () =>
    Effect.gen(function* () {
      // An older machine, and one whose capabilities can't be read now: neither is trusted to apply them.
      for (const there of [peer({}), peer("unreachable")]) {
        const refused = yield* Effect.flip(start(there));
        assert.include(refused.reason, "mcpServers");
        assert.deepStrictEqual(there.calls, []);
      }
    }),
);

it.effect("a machine with launchToolScope gets the scoped launch alone, naming the servers", () =>
  Effect.gen(function* () {
    const there = peer({ launchToolScope: true });
    assert.deepStrictEqual(yield* start(there), {
      threadId: "thread-b",
      turnId: "turn-1",
      environment: "env-b",
    });
    assert.deepStrictEqual(
      there.calls.map((call) => call.tool),
      ["t3_project_list", "t3_thread_launch_scoped"],
    );
    assert.deepStrictEqual(there.calls[1]?.arguments.toolScope, { mcpServersOnly: ["github"] });
    assert.include(there.calls[1]?.arguments.launch, { projectId: "p-b", message: "Open." });
  }),
);

it.effect("a server's capabilities decode with and without launchToolScope", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownEffect(ExecutionEnvironmentCapabilities);
    assert.isUndefined((yield* decode({ repositoryIdentity: true })).launchToolScope);
    assert.isTrue(
      (yield* decode({ repositoryIdentity: true, launchToolScope: true })).launchToolScope,
    );
  }),
);
