import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { OrchestratorToolkit } from "./tools.ts";

// Oversized page sizes clamp on decode, so the schema has no `maximum`; Codex also drops
// bounds from its TypeScript view. The description is the only place a model sees a limit.
it("states t3_thread_read page size limits in the parameter descriptions", () => {
  const schema = Tool.getJsonSchema(OrchestratorToolkit.tools.t3_thread_read) as {
    readonly properties: Readonly<Record<string, { readonly description?: string }>>;
  };
  const limits = { limit: "100", runLimit: "50", maxCharsPerItem: "20000" };
  for (const [name, maximum] of Object.entries(limits)) {
    expect(schema.properties[name]?.description, name).toContain(maximum);
  }
});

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

// A model picks between the two handoffs by description alone, so each must name the other.
it("points t3_thread_handoff and t3_thread_fresh_handoff at each other", () => {
  const { t3_thread_handoff: move, t3_thread_fresh_handoff: fresh } = OrchestratorToolkit.tools;
  expect(fresh.description).toContain("t3_thread_handoff");
  expect(move.description).toContain("t3_thread_fresh_handoff");
  const schema = Tool.getJsonSchema(fresh) as {
    readonly required: ReadonlyArray<string>;
    readonly properties: Readonly<Record<string, unknown>>;
  };
  expect(schema.required).toEqual(["file"]);
  expect(Object.keys(schema.properties).toSorted()).toEqual([
    "file",
    "targetEnvironmentId",
    "targetProjectId",
    "threadId",
    "title",
  ]);
});

it("refuses a t3_thread_fresh_handoff without a file", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_fresh_handoff.parametersSchema,
  );
  expect(Exit.isFailure(decode({}))).toBe(true);
  expect(Exit.isFailure(decode({ file: "  " }))).toBe(true);
  expect(Exit.isSuccess(decode({ file: "/tmp/handoff.md" }))).toBe(true);
});
