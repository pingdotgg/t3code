import {
  COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS,
  PreviewAnnotationContextRecord,
} from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import { regionAnnotation, regionBox, regionCommentRecord } from "./regionComment.ts";
import { describe, expect, it } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import { readFilePreviewResponse } from "./filePreview.ts";

describe("readFilePreviewResponse", () => {
  it("supports native AbortSignal implementations without throwIfAborted", async () => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "throwIfAborted", { value: undefined });
    await expect(readFilePreviewResponse(new Response("native text"), signal)).resolves.toEqual({
      text: "native text",
      truncated: false,
    });
  });

  it("stops consuming an unbounded response and cancels its stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readFilePreviewResponse(new Response(body), new AbortController().signal);
    expect(result.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("rejects a file that ends before its known size", async () => {
    const signal = new AbortController().signal;
    await expect(readFilePreviewResponse(new Response("half"), signal, 8)).rejects.toThrow(
      "could not be loaded",
    );
  });
});

const isPreviewRecord = Schema.is(PreviewAnnotationContextRecord);

it("keeps the clipped region and file reference when a long comment reaches the composer limit", () => {
  const bounds = { width: 800, height: 600 };
  const rect = regionBox({ x: 900, y: 265 }, { x: 510, y: -20 }, bounds);
  const input = {
    id: "region-1",
    path: "design/overview.html",
    selection: { rect, bounds, surface: "viewport" as const, scroll: { x: 0, y: 400 } },
    comment: "x".repeat(COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS),
    createdAt: "2026-12-27T00:00:00Z",
  };
  const record = regionCommentRecord(input);
  expect(isPreviewRecord(record)).toBe(true);
  expect(record.pageUrl).toBe(input.path);
  expect(record.comment).toBe(regionAnnotation(input).comment);
  expect(record.comment).toMatch(
    /\[top-left \(510, 0\), size 290×265 in 800×600 viewport, scroll 0, 400\]$/,
  );
});
