import { DesktopToolError } from "@t3tools/contracts";
import type * as McpSchema from "effect/ai/McpSchema";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const VanatorResolvedAppEntry = Schema.Struct({
  name: Schema.String,
  app_id: Schema.String,
  executable: Schema.NullOr(Schema.String),
});
export type VanatorResolvedAppEntry = typeof VanatorResolvedAppEntry.Type;

export const VanatorClosestAppEntry = Schema.Struct({
  name: Schema.String,
  app_id: Schema.String,
});
export type VanatorClosestAppEntry = typeof VanatorClosestAppEntry.Type;

export const VanatorResolveAppResult = Schema.Struct({
  query: Schema.String,
  exact: Schema.NullOr(VanatorResolvedAppEntry),
  ambiguous: Schema.Boolean,
  closest: Schema.NullOr(VanatorClosestAppEntry),
});
export type VanatorResolveAppResult = typeof VanatorResolveAppResult.Type;

export const VanatorWindowInfo = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  process: Schema.NullOr(Schema.String),
  handle: Schema.NullOr(Schema.Number),
});
export type VanatorWindowInfo = typeof VanatorWindowInfo.Type;

export const VanatorPointInfo = Schema.Struct({
  loc: Schema.Tuple([Schema.Number, Schema.Number]),
  process: Schema.NullOr(Schema.String),
  window_title: Schema.NullOr(Schema.String),
  element_name: Schema.NullOr(Schema.String),
  control_type: Schema.NullOr(Schema.String),
  is_password: Schema.Boolean,
});
export type VanatorPointInfo = typeof VanatorPointInfo.Type;

export const VanatorResolveTargetResult = Schema.Struct({
  foreground: Schema.NullOr(VanatorWindowInfo),
  points: Schema.Array(VanatorPointInfo),
  window: Schema.NullOr(VanatorWindowInfo),
});
export type VanatorResolveTargetResult = typeof VanatorResolveTargetResult.Type;

const decodeResolveApp = Schema.decodeUnknownEffect(VanatorResolveAppResult);
const decodeResolveTarget = Schema.decodeUnknownEffect(VanatorResolveTargetResult);
const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface DesktopToolImage {
  readonly mimeType: string;
  readonly data: string;
}

export interface DesktopToolContent {
  readonly text: string;
  readonly images: ReadonlyArray<DesktopToolImage>;
}

/** Extracts text and base64-encoded images from a Windows-MCP `CallToolResult`. */
export function extractCallToolContent(result: McpSchema.CallToolResult): DesktopToolContent {
  const texts: Array<string> = [];
  const images: Array<DesktopToolImage> = [];
  for (const block of result.content) {
    if (block.type === "text") {
      texts.push(block.text);
    } else if (block.type === "image") {
      const data =
        typeof block.data === "string" ? block.data : Buffer.from(block.data).toString("base64");
      images.push({ mimeType: block.mimeType, data });
    }
  }
  return { text: texts.join("\n"), images };
}

function extractRawJsonPayload(
  toolName: string,
  result: McpSchema.CallToolResult,
): Effect.Effect<unknown, DesktopToolError> {
  const { text } = extractCallToolContent(result);
  if (result.isError === true) {
    return Effect.fail(
      new DesktopToolError({
        code: "resolution_failed",
        reason: text.trim() || `${toolName} failed.`,
      }),
    );
  }
  if (text.trim().length > 0) {
    return decodeJsonUnknown(text).pipe(
      Effect.catch(() =>
        result.structuredContent !== undefined
          ? Effect.succeed(unwrapStructuredResult(result.structuredContent))
          : Effect.fail(
              new DesktopToolError({
                code: "resolution_failed",
                reason: `${toolName} returned invalid JSON.`,
              }),
            ),
      ),
    );
  }
  if (result.structuredContent !== undefined) {
    return Effect.succeed(unwrapStructuredResult(result.structuredContent));
  }
  return Effect.fail(
    new DesktopToolError({
      code: "resolution_failed",
      reason: `${toolName} returned an empty response.`,
    }),
  );
}

/** FastMCP wraps non-object/dict returns under `{ result: ... }` in `structuredContent`. */
function unwrapStructuredResult(value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "result" in value &&
    Object.keys(value).length === 1
  ) {
    const inner = (value as { readonly result: unknown }).result;
    if (typeof inner === "string") {
      try {
        return JSON.parse(inner) as unknown;
      } catch {
        return inner;
      }
    }
    return inner;
  }
  return value;
}

export const parseVanatorResolveApp = (
  result: McpSchema.CallToolResult,
): Effect.Effect<VanatorResolveAppResult, DesktopToolError> =>
  extractRawJsonPayload("VanatorResolveApp", result).pipe(
    Effect.flatMap((raw) =>
      decodeResolveApp(raw).pipe(
        Effect.mapError(
          () =>
            new DesktopToolError({
              code: "resolution_failed",
              reason: "VanatorResolveApp returned an unexpected payload shape.",
            }),
        ),
      ),
    ),
  );

export const parseVanatorResolveTarget = (
  result: McpSchema.CallToolResult,
): Effect.Effect<VanatorResolveTargetResult, DesktopToolError> =>
  extractRawJsonPayload("VanatorResolveTarget", result).pipe(
    Effect.flatMap((raw) =>
      decodeResolveTarget(raw).pipe(
        Effect.mapError(
          () =>
            new DesktopToolError({
              code: "resolution_failed",
              reason: "VanatorResolveTarget returned an unexpected payload shape.",
            }),
        ),
      ),
    ),
  );
