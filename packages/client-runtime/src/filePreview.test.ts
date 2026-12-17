import { describe, expect, it } from "vite-plus/test";
import { getFiletypeFromFileName } from "@pierre/diffs/utils/getFiletypeFromFileName";
import "./highlightingExtensions.ts";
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
});

describe("highlighting extensions", () => {
  it.each([["events.ndjson", "jsonl"]])("maps %s to %s", (name, language) => {
    expect(getFiletypeFromFileName(name)).toBe(language);
  });
});
