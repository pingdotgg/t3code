import * as NodeAssert from "node:assert/strict";
import { onTestFinished, test } from "vite-plus/test";

import { createComputerUseRepl, diffComputerUseState } from "./ComputerUseRepl.ts";
import type { ComputerUseToolResult } from "./ComputerUseService.ts";

const STATE = [
  'Window: "Calculator", App: Calculator.',
  "0 standard window Calculator",
  "\t1 button 1 ID: One",
  "\t2 button 2 ID: Two",
].join("\n");

const text = (value: string, isError = false): ComputerUseToolResult => ({
  isError,
  details: {},
  content: [{ type: "text", text: value }],
});

test("a script batches policy-checked calls, keeps state per thread and returns only what it prints", async () => {
  const repl = createComputerUseRepl();
  onTestFinished(repl.closeAll);
  const calls: Array<[string, Record<string, unknown>]> = [];
  const call = async (toolName: string, args: Record<string, unknown>) => {
    calls.push([toolName, args]);
    if (toolName === "computer_type_text") return text("No focused text field.", true);
    return text(STATE);
  };

  const first = await repl.run({
    sessionKey: "thread-1",
    call,
    code: `
      await computer.click({ app: "Calculator", match: /ID: Two$/ });
      globalThis.clicked = (await computer.find("Calculator", "ID: Two"))[0].index;
      print(typeof require, typeof process);
      await computer.typeText({ app: "Calculator", text: "x" }).catch((error) => print(error.message));
      await computer.click({ app: "Calculator", match: "button" });
      print("unreachable");
    `,
  });
  const second = await repl.run({ sessionKey: "thread-1", call, code: "return clicked;" });

  NodeAssert.deepEqual(calls, [
    ["computer_get_app_state", { app: "Calculator" }],
    ["computer_click", { app: "Calculator", elementIndex: 2 }],
    ["computer_get_app_state", { app: "Calculator" }],
    ["computer_type_text", { app: "Calculator", text: "x" }],
    ["computer_get_app_state", { app: "Calculator" }],
  ]);
  NodeAssert.equal(first.isError, true);
  NodeAssert.equal(
    first.output,
    [
      "undefined undefined",
      "No focused text field.",
      "Error: 2 elements in Calculator match button; make the match specific enough for one:",
      "1 button 1 ID: One",
      "2 button 2 ID: Two",
    ].join("\n"),
  );
  NodeAssert.equal(second.output, "2");
});

test("a state diff lists only changed lines", () => {
  NodeAssert.equal(
    diffComputerUseState(STATE, STATE.replace("1 button 1", "1 button 1 (selected)")),
    "+ \t1 button 1 (selected) ID: One\n- \t1 button 1 ID: One",
  );
});
