import { describe, expect, test } from "bun:test";

import { connectConnPanel, definePanel, defineTool, type JsonValue, t } from "@conn/panel-sdk";

const env = { context: { ownerKey: "o" }, bridge: null, source: "agent" } as const;

function panelReturning(result: () => unknown) {
  return definePanel({
    id: "result-test",
    name: "Result test",
    entry: "dist/index.html",
    tools: {
      // The cast lets the test return values the handler type would reject.
      probe: defineTool({
        description: "Probe.",
        input: t.object({}),
        handler: result as () => JsonValue,
      }),
    },
  });
}

describe("tool results", () => {
  test("UI and agent calls receive the same plain JSON copy", async () => {
    const value = { list: [1, "a", true, null], nested: { keep: 1, drop: undefined } };
    const panel = panelReturning(() => value);
    const win = { location: { search: "" } } as unknown as Window;
    const client = connectConnPanel(panel, { window: win, applyTheme: false });
    const fromUi = await client.call("probe", {});
    const fromAgent = await client.api.handleToolCall("probe", {});
    expect(fromUi).toEqual({ list: [1, "a", true, null], nested: { keep: 1 } });
    expect(fromAgent).toEqual(fromUi);
    expect(fromUi).not.toBe(value);
  });

  test("a handler that returns nothing yields null", async () => {
    await expect(panelReturning(() => undefined).run("probe", {}, env)).resolves.toBeNull();
  });

  test.each<[string, () => unknown, string]>([
    ["a Date", () => ({ at: new Date(0) }), "probe result.at is a Date"],
    ["a Map", () => new Map(), "probe result is a Map"],
    ["NaN", () => ({ n: Number.NaN }), "probe result.n must be a finite number"],
    ["a bigint", () => [1n], "probe result[0] is a bigint"],
    ["a function", () => ({ f() {} }), "probe result.f is a function"],
    ["undefined in an array", () => [undefined], "probe result[0] is undefined or an empty slot"],
    // oxlint-disable-next-line no-sparse-arrays -- the hole is the case under test.
    ["a sparse array", () => [1, , 3], "probe result[1] is undefined or an empty slot"],
    ["a sized empty array", () => new Array(2), "probe result[0] is undefined or an empty slot"],
    [
      "a cycle",
      () => {
        const loop: Record<string, unknown> = {};
        loop.self = loop;
        return loop;
      },
      "probe result.self is a circular reference",
    ],
  ])("rejects %s instead of changing it silently", async (_label, result, message) => {
    await expect(panelReturning(result).run("probe", {}, env)).rejects.toThrow(message);
  });

  test("shared references that are not cycles are fine", async () => {
    const shared = { a: 1 };
    await expect(panelReturning(() => [shared, shared]).run("probe", {}, env)).resolves.toEqual([
      { a: 1 },
      { a: 1 },
    ]);
  });
});

describe("encoded results", () => {
  test("an own __proto__ key stays an own key, as JSON encodes it", async () => {
    const value = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
    const result = await panelReturning(() => value).run("probe", {}, env);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.keys(result as object)).toEqual(["__proto__", "ok"]);
    expect(JSON.stringify(result)).toBe(JSON.stringify(value));
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  test("every result equals its JSON encoding", async () => {
    const values = [{ a: [1, { b: null }], c: "é🙂", d: undefined }, [true, 0, -1.5], "s", null];
    for (const value of values) {
      const result = await panelReturning(() => value).run("probe", {}, env);
      expect(result).toEqual(JSON.parse(JSON.stringify(value)));
    }
  });

  test("a handler that may return undefined is typed and delivered as null", async () => {
    const maybe = definePanel({
      id: "maybe",
      name: "Maybe",
      entry: "dist/index.html",
      tools: {
        find: defineTool({
          description: "Find.",
          input: t.object({ hit: t.boolean() }),
          handler: ({ hit }): { id: number } | undefined => (hit ? { id: 1 } : undefined),
        }),
      },
    });
    const win = { location: { search: "" } } as unknown as Window;
    const client = connectConnPanel(maybe, { window: win, applyTheme: false });
    const miss: { id: number } | null = await client.call("find", { hit: false });
    const hit: { id: number } | null = await client.call("find", { hit: true });
    expect([miss, hit]).toEqual([null, { id: 1 }]);
    // @ts-expect-error -- the UI never receives undefined.
    const never: undefined = await client.call("find", { hit: false });
    expect(never).toBeNull();
  });
});
