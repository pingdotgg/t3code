import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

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

it("accepts optional outputSchema on delegate_task", () => {
  const decode = Schema.decodeUnknownExit(OrchestratorToolkit.tools.delegate_task.parametersSchema);
  expect(Exit.isSuccess(decode({ task: "Check status" }))).toBe(true);
  expect(
    Exit.isSuccess(
      decode({
        task: "Check status",
        outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      }),
    ),
  ).toBe(true);
});
