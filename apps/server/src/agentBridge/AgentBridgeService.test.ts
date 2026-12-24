import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { MessageId, ProviderTurnId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AGENT_BRIDGE_DRIVER_KIND } from "@t3tools/provider-agent-bridge/server";
import * as Hub from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { WorkspaceFileSystem } from "../workspace/WorkspaceFileSystem.ts";
import { AgentBridgeService, layer, toShareExchanges } from "./AgentBridgeService.ts";

function bridge(id: string): ProviderInstance {
  const instanceId = ProviderInstanceId.make(id);
  return {
    instanceId,
    driverKind: AGENT_BRIDGE_DRIVER_KIND,
    enabled: true,
    displayName: undefined,
    continuationIdentity: { driverKind: AGENT_BRIDGE_DRIVER_KIND, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Unexpected provider session");
    },
    get snapshot(): never {
      throw new Error("Unexpected provider probe");
    },
    get textGeneration(): never {
      throw new Error("Unexpected text generation");
    },
  };
}

it.effect("delivers and redelivers Muse messages without looking up company context", () => {
  const reads: string[] = [];
  const instances = [bridge("museBot"), bridge("grokBot")];
  const epoch = "1970-01-01T00:00:00.000Z";
  const services = Layer.mergeAll(
    Hub.layer,
    NodeCrypto.layer,
    liveThreadsLayer,
    Layer.mock(ThreadLaunchService)({}),
    Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed(instances) }),
    Layer.mock(ProjectService)({
      getShell: (id) =>
        Effect.sync(() => {
          reads.push("project");
          return Option.some({
            id,
            title: "Acme",
            workspaceRoot: "/acme",
            defaultModelSelection: null,
            scripts: [],
            createdAt: epoch,
            updatedAt: epoch,
          });
        }),
    }),
    Layer.mock(WorkspaceFileSystem)({
      readFile: ({ relativePath }) =>
        Effect.sync(() => {
          reads.push(relativePath);
          return {
            relativePath,
            contents: "private",
            byteLength: 7,
            truncated: false,
            exists: true,
          };
        }),
    }),
  );
  return Effect.gen(function* () {
    const hub = yield* Hub.AgentBridgeHub;
    const service = yield* AgentBridgeService;
    const replies: string[] = [];
    for (const { instanceId } of instances) {
      yield* hub.open({
        instanceId,
        threadId: ThreadId.make("thread:" + instanceId),
        providerTurnId: ProviderTurnId.make("turn:" + instanceId),
        message: {
          messageId: MessageId.make("message:" + instanceId),
          text: "Hello",
          attachmentNames: ["payroll.csv"],
          createdAt: DateTime.makeUnsafe(epoch),
        },
        reply: ({ text }) =>
          Effect.sync(() => {
            replies.push(text);
          }),
        requestApproval: () => Effect.die("Unexpected approval"),
      });
    }
    const message = {
      threadId: ThreadId.make("thread:museBot"),
      threadTitle: null,
      projectId: null,
      project: null,
      brain: [],
      messages: [{ text: "Hello", createdAt: epoch, attachments: [] }],
    };
    expect((yield* service.inbox("museBot")).tasks).toEqual([{ ...message, redelivered: false }]);
    yield* TestClock.adjust(Hub.AGENT_BRIDGE_REDELIVER_AFTER);
    expect((yield* service.inbox("museBot")).tasks).toEqual([{ ...message, redelivered: true }]);
    expect(reads).toEqual([]);
    yield* service.reply({ agent: "museBot", threadId: message.threadId, text: "Hi", done: true });
    expect(replies).toEqual(["Hi"]);

    const [grok] = (yield* service.inbox("grokBot")).tasks;
    expect(grok?.project).toBe("Acme");
    expect(grok?.messages[0]?.attachments).toEqual(["payroll.csv"]);
    expect(grok?.brain.map((file) => file.path)).toEqual([
      "company/BRAIN.md",
      "company/CHANNELS.md",
      "company/DESIGN.md",
    ]);
  }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(services))));
});

describe("toShareExchanges", () => {
  it("answers each run of user messages with the agent replies that follow", () => {
    expect(
      toShareExchanges([
        { role: "agent", text: "Morning! Three leads replied." },
        { role: "user", text: "Show me" },
        { role: "user", text: "  " },
        { role: "user", text: "the warm ones" },
        { role: "agent", text: "Acme and Birch." },
        { role: "agent", text: "Draft replies?" },
        { role: "user", text: "Yes" },
        { role: "agent", text: "Sent." },
        { role: "user", text: "/compact" },
        { role: "agent", text: "Compacted." },
      ]),
    ).toEqual([
      { text: "(Earlier in this conversation)", replies: ["Morning! Three leads replied."] },
      { text: "Show me\n\nthe warm ones", replies: ["Acme and Birch.", "Draft replies?"] },
      { text: "Yes", replies: ["Sent.", "Compacted."] },
    ]);
  });
});
