import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TandemActElementInput,
  TandemListTabsInput,
  TandemListWindowsInput,
  TandemReadScreenInput,
} from "@t3tools/contracts/tandemCoreTools";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import {
  TandemListToolkit,
  TandemReadScreenToolkit,
  TandemWriteToolkit,
} from "../mcp/toolkits/desktop/tandemTools.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as DesktopControl from "./DesktopControl.ts";
import * as TandemCoreTools from "./TandemCoreTools.ts";

const caller = { threadId: ThreadId.make("thread-a") };

const bounds = { x: -3440, y: -382, width: 1720, height: 1415 };
const window = {
  windowId: 41,
  app: "Brave Browser",
  title: "Inbox",
  displayId: 2,
  bounds,
  minimized: false,
  frontmost: true,
};

const setup = (options: { readonly enabled?: boolean; readonly reply?: unknown }) => {
  const calls: Array<{ op: DesktopControl.TandemOp; params: Readonly<Record<string, unknown>> }> =
    [];
  // The Mac is the boundary under test: what reaches it, and what it answers.
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- only `extended` is this service's dependency
  const desktop = Layer.mock(DesktopControl.DesktopControl)({
    extended: (op, params) =>
      Effect.sync(() => {
        calls.push({ op, params });
        return options.reply ?? { result: { ok: true, window } };
      }),
  });
  const layer = TandemCoreTools.layer.pipe(
    Layer.provide(desktop),
    Layer.provide(
      ServerSettingsService.layerTest({ tandemExtendedToolsEnabled: options.enabled ?? true }),
    ),
  );
  return { calls, layer };
};

describe("TandemCoreTools", () => {
  it.effect("refuses every call while the setting is off, without touching the Mac", () => {
    const { calls, layer } = setup({ enabled: false });
    return Effect.gen(function* () {
      const service = yield* TandemCoreTools.TandemCoreTools;
      const read = yield* service.readScreen({}, caller).pipe(Effect.flip);
      const write = yield* service
        .manageWindow({ action: "focus", windowId: 41, idempotencyKey: "a" }, caller)
        .pipe(Effect.flip);
      expect([read.message, write.message]).toEqual([
        expect.stringContaining("desktop_observe"),
        expect.stringContaining("Settings > Tandem"),
      ]);
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("cuts a list to its limit and says so", () => {
    const { calls, layer } = setup({
      reply: { result: { windows: [window, window, window], total: 7, truncated: false } },
    });
    return Effect.gen(function* () {
      const list = yield* (yield* TandemCoreTools.TandemCoreTools).listWindows(
        { limit: 2 },
        caller,
      );
      expect(list.windows).toHaveLength(2);
      expect(list.truncated).toBe(true);
      expect(calls[0]?.params).toMatchObject({ limit: 2 });
    }).pipe(Effect.provide(layer));
  });

  it.effect("acts once per idempotencyKey and refuses the key for other arguments", () => {
    const { calls, layer } = setup({});
    return Effect.gen(function* () {
      const service = yield* TandemCoreTools.TandemCoreTools;
      const input = { action: "tile_left", windowId: 41, idempotencyKey: "left" } as const;
      const first = yield* service.manageWindow(input, caller);
      const retry = yield* service.manageWindow(input, caller);
      expect(retry).toEqual({ ...first, replayed: true });
      expect(calls).toHaveLength(1);

      const conflict = yield* service
        .manageWindow({ ...input, action: "tile_right" }, caller)
        .pipe(Effect.flip);
      expect(conflict.message).toContain("Use a new key");

      yield* service.manageWindow({ action: "tile_left", windowId: 41 }, caller);
      expect(calls).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("passes the helper's failure on, and does not remember it for a retry", () => {
    const { calls, layer } = setup({
      reply: {
        failure: { code: "stale-element", message: "Call tandem_read_screen for current ids." },
      },
    });
    return Effect.gen(function* () {
      const service = yield* TandemCoreTools.TandemCoreTools;
      const input = { action: "press", elementId: "e-3", idempotencyKey: "p" } as const;
      const failed = yield* service.actElement(input, caller).pipe(Effect.flip);
      expect(failed).toMatchObject({
        _tag: "TandemToolError",
        code: "stale-element",
        reason: "Call tandem_read_screen for current ids.",
      });
      yield* service.actElement(input, caller).pipe(Effect.flip);
      expect(calls).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });
});

describe("Tandem core tool schemas", () => {
  const accepts = (schema: Schema.Top & { readonly DecodingServices: never }, value: unknown) =>
    Schema.decodeUnknownOption(schema)(value)._tag === "Some";

  it("bounds every limit and wait", () => {
    expect(accepts(TandemReadScreenInput, { limit: 80 })).toBe(true);
    expect(accepts(TandemReadScreenInput, { limit: 81 })).toBe(false);
    expect(accepts(TandemListWindowsInput, { limit: 51 })).toBe(false);
    expect(accepts(TandemListTabsInput, { limit: 0 })).toBe(false);
    expect(
      accepts(TandemActElementInput, { action: "press", waitFor: { timeoutMs: 10_001 } }),
    ).toBe(false);
  });

  /** Paths of properties an agent would see without a description. */
  const undescribed = (schema: unknown, path: string): ReadonlyArray<string> => {
    if (Array.isArray(schema)) return schema.flatMap((item) => undescribed(item, path));
    if (!Predicate.isObject(schema)) return [];
    const properties = Predicate.isObject(schema.properties) ? schema.properties : {};
    return [
      ...Object.entries(properties).flatMap(([name, property]) =>
        Predicate.isObject(property) && typeof property.description === "string"
          ? []
          : [`${path}.${name}`],
      ),
      ...Object.values(schema).flatMap((value) => undescribed(value, path)),
    ];
  };

  it("names, describes and annotates each tool and every property", () => {
    const all: ReadonlyArray<Tool.Any> = [
      TandemReadScreenToolkit,
      TandemListToolkit,
      TandemWriteToolkit,
    ].flatMap((toolkit) => Object.values<Tool.Any>(toolkit.tools));
    expect(all).toHaveLength(6);
    for (const tool of all) {
      expect(tool.name).toMatch(/^tandem_[a-z]+_[a-z]+$/);
      expect(Tool.getDescription(tool)!.length).toBeLessThan(1500);
      expect(undescribed(advertisedJsonSchema(tool), tool.name)).toEqual([]);
      const output = Tool.getJsonSchemaFromSchema(tool.successSchema);
      expect(output.type).toBe("object");
      expect(undescribed(output, `${tool.name} output`)).toEqual([]);
    }
  });
});
