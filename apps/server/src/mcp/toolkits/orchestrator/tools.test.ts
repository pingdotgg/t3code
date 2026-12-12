import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { ProjectToolkit } from "../project/tools.ts";
import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

// MCP clients such as claude.ai refuse "Always allow" for tools that advertise `destructiveHint: true`.
it("advertises thread tools that only add or rename as non-destructive", () => {
  const destructive = (tool: Tool.Any) => Context.get(tool.annotations, Tool.Destructive);
  expect(destructive(ProjectToolkit.tools.t3_thread_launch)).toBe(false);
  expect(destructive(OrchestratorToolkit.tools.t3_thread_send)).toBe(false);
  expect(destructive(OrchestratorToolkit.tools.t3_thread_update)).toBe(false);
});
