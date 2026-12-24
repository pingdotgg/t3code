import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { startTurnsInMode } from "./startTurnsInMode.ts";

const refused = AsyncResult.failure(Cause.fail(new Error("active turn")));

function setup(options: { readonly refuses?: string } = {}) {
  const sent: string[] = [];
  let savedRuntimeMode: RuntimeMode = "full-access";
  const reply = (name: string) => {
    sent.push(name);
    return name === options.refuses ? refused : AsyncResult.success(undefined);
  };
  const turn = (text: string, runtimeMode: RuntimeMode) => ({
    threadId: ThreadId.make("thread"),
    message: { messageId: MessageId.make(text), role: "user" as const, text, attachments: [] },
    runtimeMode,
    interactionMode: "default" as const,
    dispatchMode: "queue" as const,
  });
  const send = (runtimeMode: RuntimeMode, first: string, ...rest: string[]) =>
    startTurnsInMode({
      environmentId: EnvironmentId.make("env"),
      savedRuntimeMode,
      turns: [turn(first, runtimeMode), ...rest.map((text) => turn(text, runtimeMode))],
      setRuntimeMode: async ({ input }) => {
        const result = reply(input.runtimeMode);
        if (result._tag === "Success") savedRuntimeMode = input.runtimeMode;
        return result;
      },
      startTurn: async ({ input }) => reply(input.message.text),
    });
  return { sent, send };
}

it("saves each new permission pick on the thread before queueing its message", async () => {
  const { sent, send } = setup();
  await send("approval-required", "A");
  await send("full-access", "B");
  await send("full-access", "/compact", "C");

  expect(sent).toEqual(["approval-required", "A", "full-access", "B", "/compact", "C"]);
});

it("sends nothing when the permission change is refused", async () => {
  const { sent, send } = setup({ refuses: "approval-required" });

  expect(await send("approval-required", "A")).toBe(refused);
  expect(sent).toEqual(["approval-required"]);
});

it("keeps the message when the compaction before it fails", async () => {
  const { sent, send } = setup({ refuses: "/compact" });

  expect(await send("full-access", "/compact", "A")).toBe(refused);
  expect(sent).toEqual(["/compact"]);
});
