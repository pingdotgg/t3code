import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as V1 from "./_generated/schema-v1.gen.ts";
import * as V2 from "./schema.ts";
import { groupV2SessionUpdateVariants } from "./_internal/shared.ts";

describe("pinned ACP wire schemas", () => {
  it("validates known content variants without accepting malformed ones as future content", () => {
    const accepts = Schema.is(V2.ContentBlock);
    expect(accepts({ type: "text", text: "hello" })).toBe(true);
    expect(accepts({ type: "text" })).toBe(false);
    expect(accepts({ type: "image", data: "aGVsbG8=" })).toBe(false);
    expect(accepts({ type: "future_content", payload: { value: 1 } })).toBe(true);
  });

  // protocol.ts decodes each session update kind against only the v2 variants that name it.
  it("keeps every named v2 session update kind out of the catch-all variant", () => {
    const { byKind, catchAll } = groupV2SessionUpdateVariants();
    expect(byKind.has("state_update")).toBe(true);
    expect(catchAll).toHaveLength(1);
    const acceptsInCatchAll = Schema.is(Schema.make<Schema.Codec<unknown>>(catchAll[0]!));
    expect(acceptsInCatchAll({ sessionUpdate: "_custom" })).toBe(true);
    for (const kind of byKind.keys())
      expect(acceptsInCatchAll({ sessionUpdate: kind })).toBe(false);
  });

  it("decodes titled multi-select form fields in v1 and v2", () => {
    const titled = (anyOf: ReadonlyArray<unknown>) => ({
      sessionId: "session-1",
      mode: "form",
      message: "Pick areas",
      requestedSchema: {
        type: "object",
        properties: { areas: { type: "array", minItems: 1, items: { anyOf } } },
        required: ["areas"],
      },
    });
    const form = titled([
      { const: "api", title: "API", description: "Server routes" },
      { const: "ui", title: "Interface" },
    ]);
    for (const request of [V1.CreateElicitationRequest, V2.CreateElicitationRequest]) {
      expect(Schema.decodeUnknownSync(request)(form)).toEqual(form);
      expect(Schema.is(request)(titled([{ const: "api" }]))).toBe(false);
    }
  });

  it("accepts any v1 config value tag except a boolean tag on a value id", () => {
    const isSetConfig = Schema.is(V1.SetSessionConfigOptionRequest);
    const request = { sessionId: "session-1", configId: "model", value: "fast" };

    for (const type of [undefined, null, "future_tag", 1]) {
      expect(isSetConfig(type === undefined ? request : { ...request, type })).toBe(true);
    }
    expect(isSetConfig({ ...request, type: "boolean" })).toBe(false);
    expect(isSetConfig({ ...request, type: "boolean", value: true })).toBe(true);
  });
});
