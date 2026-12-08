import { describe, expect, it } from "@effect/vitest";
import { McpSchema } from "effect/ai";
import * as Effect from "effect/Effect";

import {
  extractCallToolContent,
  parseVanatorResolveApp,
  parseVanatorResolveTarget,
} from "./vanatorResolveParsing.ts";

function textResult(text: string, isError = false) {
  return new McpSchema.CallToolResult({
    isError,
    content: [{ type: "text", text }],
  });
}

describe("vanatorResolveParsing", () => {
  it.effect("parses VanatorResolveApp exact path-style executable fixture", () =>
    Effect.gen(function* () {
      const fixture = JSON.stringify({
        query: "notepad",
        exact: {
          name: "Notepad",
          app_id: "C:\\Windows\\System32\\notepad.exe",
          executable: "C:\\Windows\\System32\\notepad.exe",
        },
        ambiguous: false,
        closest: {
          name: "Notepad",
          app_id: "C:\\Windows\\System32\\notepad.exe",
        },
      });
      const parsed = yield* parseVanatorResolveApp(textResult(fixture));
      expect(parsed).toEqual({
        query: "notepad",
        exact: {
          name: "Notepad",
          app_id: "C:\\Windows\\System32\\notepad.exe",
          executable: "C:\\Windows\\System32\\notepad.exe",
        },
        ambiguous: false,
        closest: {
          name: "Notepad",
          app_id: "C:\\Windows\\System32\\notepad.exe",
        },
      });
    }),
  );

  it.effect("parses VanatorResolveApp packaged app (null executable), ambiguous, and missing", () =>
    Effect.gen(function* () {
      const packaged = yield* parseVanatorResolveApp(
        textResult(
          JSON.stringify({
            query: "Calculator",
            exact: {
              name: "Calculator",
              app_id: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
              executable: null,
            },
            ambiguous: false,
            closest: null,
          }),
        ),
      );
      expect(packaged.exact?.executable).toBeNull();

      const missing = yield* parseVanatorResolveApp(
        textResult(
          JSON.stringify({
            query: "Command Promp",
            exact: null,
            ambiguous: false,
            closest: {
              name: "Command Prompt",
              app_id: "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\cmd.exe",
            },
          }),
        ),
      );
      expect(missing.exact).toBeNull();
      expect(missing.ambiguous).toBe(false);
      expect(missing.closest?.name).toBe("Command Prompt");

      const ambiguous = yield* parseVanatorResolveApp(
        textResult(
          JSON.stringify({
            query: "Python",
            exact: null,
            ambiguous: true,
            closest: null,
          }),
        ),
      );
      expect(ambiguous.ambiguous).toBe(true);
    }),
  );

  it.effect("parses VanatorResolveTarget fixture with foreground, points, and window", () =>
    Effect.gen(function* () {
      const fixture = JSON.stringify({
        foreground: {
          process: "notepad.exe",
          title: "Untitled - Notepad",
          handle: 42100,
        },
        points: [
          {
            loc: [120, 340],
            process: "notepad.exe",
            window_title: "Untitled - Notepad",
            element_name: "Text Editor",
            control_type: "DocumentControl",
            is_password: false,
          },
          {
            loc: [500, 600],
            process: "chrome.exe",
            window_title: "Sign in",
            element_name: "Password",
            control_type: "EditControl",
            is_password: true,
          },
        ],
        window: {
          title: "Untitled - Notepad",
          process: "notepad.exe",
          handle: 42100,
        },
      });
      const parsed = yield* parseVanatorResolveTarget(textResult(fixture));
      expect(parsed.foreground).toEqual({
        process: "notepad.exe",
        title: "Untitled - Notepad",
        handle: 42100,
      });
      expect(parsed.points).toHaveLength(2);
      expect(parsed.points[1]?.is_password).toBe(true);
      expect(parsed.window?.handle).toBe(42100);
    }),
  );

  it.effect("supports structuredContent wrapper fallback and fails on error or bad payloads", () =>
    Effect.gen(function* () {
      const structured = new McpSchema.CallToolResult({
        isError: false,
        content: [],
        structuredContent: {
          result: {
            foreground: null,
            points: [],
            window: null,
          },
        },
      });
      const parsed = yield* parseVanatorResolveTarget(structured);
      expect(parsed).toEqual({ foreground: null, points: [], window: null });

      const errResult = yield* parseVanatorResolveApp(textResult("Start Menu failed", true)).pipe(
        Effect.flip,
      );
      expect(errResult.code).toBe("resolution_failed");
      expect(errResult.reason).toBe("Start Menu failed");

      const malformed = yield* parseVanatorResolveApp(textResult("{not json")).pipe(Effect.flip);
      expect(malformed.code).toBe("resolution_failed");

      const wrongShape = yield* parseVanatorResolveTarget(
        textResult(JSON.stringify({ ok: true })),
      ).pipe(Effect.flip);
      expect(wrongShape.code).toBe("resolution_failed");
    }),
  );

  it("extracts text and base64 image blocks from CallToolResult", () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const result = new McpSchema.CallToolResult({
      isError: false,
      content: [
        { type: "text", text: "Line 1" },
        { type: "image", mimeType: "image/png", data: pngBytes },
        { type: "text", text: "Line 2" },
      ],
    });
    const extracted = extractCallToolContent(result);
    expect(extracted.text).toBe("Line 1\nLine 2");
    expect(extracted.images).toEqual([
      { mimeType: "image/png", data: Buffer.from(pngBytes).toString("base64") },
    ]);
  });
});
