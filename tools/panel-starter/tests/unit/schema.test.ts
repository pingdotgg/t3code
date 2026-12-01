import { describe, expect, test } from "bun:test";

import { type Infer, type InferInput, t, ToolArgumentError } from "@conn/panel-sdk";

const input = t.object({
  text: t.string({ minLength: 1, maxLength: 5 }),
  tone: t.default(t.enum(["info", "warning"]), "info"),
  count: t.optional(t.number({ integer: true, minimum: 0 })),
  tags: t.optional(t.array(t.string(), { maxItems: 2 })),
  pinned: t.optional(t.boolean()),
});

describe("t schema", () => {
  test("emits the JSON Schema Conn advertises to agents", () => {
    expect(input.json).toEqual({
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, maxLength: 5 },
        tone: { type: "string", enum: ["info", "warning"], default: "info" },
        count: { type: "integer", minimum: 0 },
        tags: { type: "array", items: { type: "string" }, maxItems: 2 },
        pinned: { type: "boolean" },
      },
      required: ["text"],
      additionalProperties: false,
    });
  });

  test("fills defaults and keeps omitted optionals absent", () => {
    expect(input.parse({ text: "hi" }, "args")).toEqual({ text: "hi", tone: "info" });
    expect(input.parse({ text: "hi", tone: "warning", count: 2, tags: ["a"] }, "args")).toEqual({
      text: "hi",
      tone: "warning",
      count: 2,
      tags: ["a"],
    });
  });

  test.each([
    [null, "args must be an object"],
    [[], "args must be an object"],
    [{}, "args.text is required"],
    [{ text: 1 }, "args.text must be a string"],
    [{ text: "" }, "args.text must not be empty"],
    [{ text: "toolong" }, "args.text must be at most 5 characters"],
    [{ text: "a", tone: "loud" }, 'args.tone must be one of "info", "warning"'],
    [{ text: "a", count: 1.5 }, "args.count must be an integer"],
    [{ text: "a", count: -1 }, "args.count must be >= 0"],
    [{ text: "a", tags: ["x", 2] }, "args.tags[1] must be a string"],
    [{ text: "a", tags: ["x", "y", "z"] }, "args.tags must have at most 2 items"],
    [{ text: "a", pinned: "yes" }, "args.pinned must be a boolean"],
    [{ text: "a", colour: "red" }, "args.colour is not a known argument"],
    [{ text: "a", toString: "x" }, "args.toString is not a known argument"],
    [{ text: null }, "args.text must be a string"],
    [{ text: "a", tone: null }, 'args.tone must be one of "info", "warning"'],
    [{ text: "a", count: null }, "args.count must be a number"],
    [{ text: "🙂🙂🙂🙂🙂🙂" }, "args.text must be at most 5 characters"],
  ])("rejects %j", (value, message) => {
    expect(() => input.parse(value, "args")).toThrow(new ToolArgumentError(message));
  });
});

describe("JSON Schema and runtime agree", () => {
  test("lengths count code points, as JSON Schema does", () => {
    expect(input.parse({ text: "🙂🙂🙂🙂🙂" }, "args")).toMatchObject({ text: "🙂🙂🙂🙂🙂" });
  });

  test("nonBlank is a schema pattern and a runtime rule", () => {
    const text = t.string({ minLength: 1, nonBlank: true });
    expect(text.json).toEqual({ type: "string", minLength: 1, pattern: "\\S" });
    expect(() => text.parse(" \n\t ", "text")).toThrow(
      new ToolArgumentError("text must not be blank"),
    );
    expect(text.parse(" ok ", "text")).toBe(" ok ");
  });

  test("a default must satisfy its schema", () => {
    expect(() => t.default(t.string({ minLength: 3 }), "no")).toThrow(
      "default must be at least 3 characters",
    );
  });

  test("nested defaults fill in, and each call gets its own copy", () => {
    const options = t.object({
      filters: t.default(
        t.object({
          tags: t.default(t.array(t.string()), []),
          limit: t.default(t.number({ integer: true }), 10),
        }),
        {},
      ),
    });
    expect(options.json.properties).toEqual({
      filters: {
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" }, default: [] },
          limit: { type: "integer", default: 10 },
        },
        additionalProperties: false,
        default: {},
      },
    });
    const first = options.parse({}, "args");
    first.filters.tags.push("mutated");
    expect(options.parse({}, "args")).toEqual({ filters: { tags: [], limit: 10 } });
    expect(options.parse({ filters: { limit: 3 } }, "args")).toEqual({
      filters: { tags: [], limit: 3 },
    });

    // Callers may omit defaulted fields at any depth; handlers always receive them.
    const input: InferInput<typeof options> = { filters: { limit: 3 } };
    const output: Infer<typeof options> = { filters: { tags: [], limit: 3 } };
    // @ts-expect-error -- the handler-side type always has the defaulted `tags`.
    const missing: Infer<typeof options> = { filters: { limit: 3 } };
    expect([input, output, missing]).toHaveLength(3);
  });
});
