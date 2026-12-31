import { expect, it } from "@effect/vitest";
import * as Tool from "effect/ai/Tool";
import * as Context from "effect/Context";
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

it("lets Codex read a referenced prompt without an approval below Full access", () => {
  const { annotations } = OrchestratorToolkit.tools.t3_thread_read;
  expect(Context.get(annotations, Tool.Destructive)).toBe(false);
  expect(Context.get(annotations, Tool.OpenWorld)).toBe(false);
});
