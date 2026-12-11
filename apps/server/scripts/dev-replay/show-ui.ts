import * as NodeServices from "@effect/platform-node/NodeServices";
import { ShowUiResult, type ShowUiView } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { McpClient, McpProtocol } from "effect/ai";
import * as ChildProcess from "effect/process/ChildProcess";

const views = {
  plan: {
    type: "plan",
    title: "How should we roll this out?",
    plans: [
      {
        id: "pilot",
        title: "Pilot first",
        detail: "Start with one team. Check feedback before expanding.",
      },
      {
        id: "launch",
        title: "Launch to everyone",
        detail: "Release in one step. Monitor errors and keep a rollback ready.",
      },
    ],
  },
  checklist: {
    type: "checklist",
    title: "Which release checks are complete?",
    items: [
      { id: "owner", label: "Assign a rollout owner" },
      { id: "monitor", label: "Review the monitoring dashboard" },
      { id: "rollback", label: "Verify the rollback procedure" },
    ],
  },
} satisfies Record<string, ShowUiView>;

const T3Bridge = Schema.Struct({
  name: Schema.Literal("t3-code"),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  env: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
});

export async function askShowUi(kind: keyof typeof views, servers: unknown, signal: AbortSignal) {
  const entries: ReadonlyArray<unknown> = Array.isArray(servers) ? servers : [];
  const bridge = entries.find(Schema.is(T3Bridge));
  if (!bridge) throw new Error("Replay did not receive the thread's T3 MCP stdio server.");
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* McpClient.McpClient;
      const tool = (yield* client.listTools()).find(({ name }) => name === "show_ui");
      if (tool === undefined)
        return yield* new Cause.NoSuchElementError(
          "The thread's T3 MCP server does not offer show_ui.",
        );
      return yield* client.callTool({
        tool,
        arguments: { view: views[kind], clientRequestId: `rollout-${kind}` },
        schema: ShowUiResult,
      });
    }).pipe(
      Effect.provide(
        McpClient.layerStdio({
          name: "t3-dev-replay",
          version: "1",
          protocol: McpProtocol.v2025_06_18,
          command: ChildProcess.make(bridge.command, bridge.args, {
            env: Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])),
            extendEnv: true,
          }),
        }).pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
    { signal },
  );
  if (result.status === "cancelled") return "cancelled.";
  if (result.status === "displayed") return "displayed.";
  const { answer } = result;
  if (answer.type === "plan")
    return `submitted plan ${answer.planId}${answer.note ? ` with note: ${answer.note}` : "."}`;
  if (answer.type === "composition") return `submitted values: ${JSON.stringify(answer.values)}`;
  return `submitted checklist (${answer.checkedIds.join(", ") || "none checked"}).`;
}
