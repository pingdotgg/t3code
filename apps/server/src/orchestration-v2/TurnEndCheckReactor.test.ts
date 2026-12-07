import { assert, it } from "@effect/vitest";

import {
  checkDepth,
  firstSighting,
  hookLabel,
  hookRefusal,
  lastUserMessage,
  mcpToolOf,
  parseHooks,
  pushDepth,
  assistantTextsOf,
  toolCallsOf,
  toolCallsWithin,
  turnCheckOf,
  turnReply,
} from "./TurnEndCheckReactor.ts";

it("counts consecutive pushes from the starting message id", () => {
  assert.strictEqual(pushDepth(undefined), 0);
  assert.strictEqual(pushDepth("message:user:abc"), 0);
  assert.strictEqual(pushDepth("message:turn-end-check:1:thread:run"), 1);
  assert.strictEqual(pushDepth("message:turn-end-check:2:thread:run"), 2);
  // An id without a readable depth is treated as the last allowed push, so it never loops.
  assert.strictEqual(pushDepth("message:turn-end-check:thread:run"), 3);
});

it("reads a Stop hook's block decision and ignores anything else", () => {
  assert.strictEqual(hookRefusal(""), null);
  assert.strictEqual(hookRefusal("not json"), null);
  assert.strictEqual(hookRefusal('{"decision":"approve"}'), null);
  assert.strictEqual(hookRefusal('{"decision":"block","reason":"  "}'), null);
  assert.strictEqual(
    hookRefusal('{"decision":"block","reason":"Run the check first."}\n'),
    "Run the check first.",
  );
});

it("reads hook commands as a colon separated list of absolute paths", () => {
  assert.deepStrictEqual(parseHooks("/nix/store/a-calques:/nix/store/b-claim"), [
    "/nix/store/a-calques",
    "/nix/store/b-claim",
  ]);
  assert.deepStrictEqual(parseHooks(""), []);
  assert.strictEqual(parseHooks("calques:/nix/store/b-claim"), null);
});

it("names each hook with its build and reads the checks back from a push id", () => {
  assert.strictEqual(
    hookLabel("/nix/store/0123456789abcdefghijklmnopqrstuv-t3-turn-end-calques"),
    "calques@01234567",
  );
  assert.strictEqual(hookLabel("/usr/local/bin/my-check"), "my-check");
  assert.deepStrictEqual(
    turnCheckOf("message:turn-end-check:1:c=announced-work+calques@01234567:mcp:t:run:r"),
    { depth: 1, checks: ["announced-work", "calques@01234567"] },
  );
  assert.deepStrictEqual(turnCheckOf("message:turn-end-check:2:mcp:t:run:r"), {
    depth: 2,
    checks: [],
  });
  assert.isNull(turnCheckOf("message:user:1"));
  assert.strictEqual(pushDepth("message:turn-end-check:2:c=calques@0123:t:r"), 2);
});

it("hands MCP tool calls to the hooks in every provider's naming", () => {
  assert.deepStrictEqual(mcpToolOf("mcp__t3-code__t3_thread_send"), {
    server: "t3-code",
    tool: "t3_thread_send",
  });
  assert.deepStrictEqual(mcpToolOf("mcp.t3-code.open_item_create"), {
    server: "t3-code",
    tool: "open_item_create",
  });
  assert.deepStrictEqual(mcpToolOf("t3-code.open_item_list"), {
    server: "t3-code",
    tool: "open_item_list",
  });
  assert.strictEqual(mcpToolOf("Read"), null);
  const calls = toolCallsOf([
    {
      type: "dynamic_tool",
      toolName: "mcp__t3-code__t3_thread_send",
      input: { threadId: "t", message: "order it again" },
    },
    { type: "dynamic_tool", toolName: "Read", input: {} },
  ] as unknown as Parameters<typeof toolCallsOf>[0]);
  assert.deepStrictEqual(calls, [
    {
      type: "mcp_tool_call",
      server: "t3-code",
      tool: "t3_thread_send",
      input: '{"threadId":"t","message":"order it again"}',
    },
  ]);
});

it("hands an edit's added and removed text to the hooks from strings or a diff", () => {
  const calls = toolCallsOf([
    { type: "file_change", fileName: "a.ts", oldStr: "old", newStr: "fetch(url)" },
    {
      type: "file_change",
      fileName: "b.ts",
      diffStr:
        "--- a/b.ts\n+++ b/b.ts\n@@ -1,2 +1,2 @@\n--- old note\n-gone\n+++i;\n+await post()\n same",
    },
  ] as unknown as Parameters<typeof toolCallsOf>[0]);
  assert.deepStrictEqual(calls, [
    { type: "file_change", file: "a.ts", added: "fetch(url)", removed: "old" },
    {
      type: "file_change",
      file: "b.ts",
      added: "++i;\nawait post()",
      removed: "-- old note\ngone",
    },
  ]);
});

it("keeps the newest assistant texts when the turn's texts pass the hook input limit", () => {
  const texts = assistantTextsOf(["plan ".repeat(5_000), "middle", "done"]);
  assert.strictEqual(texts.at(-1), "done");
  assert.strictEqual(texts.at(-2), "middle");
  assert.strictEqual(texts.join("").length, 20_000);
});

it("keeps the newest tool calls within the hook input's total budget", () => {
  const edits = Array.from({ length: 200 }, (_, index) => ({
    type: "file_change",
    fileName: `f${index}.ts`,
    oldStr: "x".repeat(20_000),
    newStr: "y".repeat(20_000),
  }));
  const calls = toolCallsOf(edits as unknown as Parameters<typeof toolCallsOf>[0]);
  const { kept, omitted } = toolCallsWithin(calls, 200_000);
  assert.ok(JSON.stringify(kept).length <= 200_000);
  assert.deepStrictEqual(kept.at(-1), calls.at(-1));
  assert.strictEqual(kept.length + omitted, 200);
});

it("checks a run once when its completion is announced again with its checkpoint", () => {
  const first = firstSighting(2);
  assert.deepStrictEqual([first("run:a"), first("run:a"), first("run:b")], [true, false, true]);
  // Past the limit the oldest id is forgotten, so memory stays bounded.
  assert.deepStrictEqual([first("run:c"), first("run:a"), first("run:c")], [true, true, false]);
});

const runItems = (items: ReadonlyArray<Record<string, unknown>>) =>
  items.map((item, ordinal) => ({ ordinal, ...item })) as unknown as Parameters<
    typeof turnReply
  >[0];
const message = (id: string, text: string, streaming = false) => ({ id, text, streaming });

it("checks a turn that ends after a user message without a written reply", () => {
  const opened = { type: "user_message", inputIntent: "turn_start", createdBy: "user", text: "go" };
  const steer = { type: "user_message", inputIntent: "steer", createdBy: "user", text: "and?" };
  const reply = (messageId: string) => ({ type: "assistant_message", messageId, text: "" });
  // No assistant message at all, or only whitespace after the last user message: the hooks run with "".
  assert.strictEqual(turnReply(runItems([opened]), []), "");
  assert.strictEqual(turnReply(runItems([opened, reply("a")]), [message("a", "\n")]), "");
  // A reply before the steer does not answer it.
  assert.strictEqual(
    turnReply(runItems([opened, reply("a"), steer, reply("b")]), [
      message("a", "Done."),
      message("b", "\n"),
    ]),
    "",
  );
  assert.strictEqual(
    turnReply(runItems([opened, reply("a"), steer, reply("b"), reply("c")]), [
      message("a", "Done."),
      message("b", "Here it is."),
      message("c", " "),
    ]),
    "Here it is.",
  );
  // A compaction turn writes no reply on purpose.
  assert.isNull(turnReply(runItems([{ ...opened, text: "/compact" }]), []));
});

it("checks a steered turn like a fresh user turn", () => {
  const pushed = "message:turn-end-check:1:c=calques@0123:t:r";
  const steer = { type: "user_message", inputIntent: "steer", createdBy: "user", text: "and?" };
  assert.strictEqual(checkDepth(pushed, runItems([])), 1);
  assert.strictEqual(checkDepth(pushed, runItems([steer])), 0);
  assert.strictEqual(
    checkDepth(pushed, runItems([{ ...steer, inputIntent: "promoted_queued_to_steer" }])),
    0,
  );
  // Only a person's steer starts the count over, so pushes stay bounded.
  assert.strictEqual(checkDepth(pushed, runItems([{ ...steer, createdBy: "agent" }])), 1);
  // Hooks judge the steer, the newest message the turn has to answer.
  assert.strictEqual(lastUserMessage(runItems([steer]))?.text, "and?");
});
