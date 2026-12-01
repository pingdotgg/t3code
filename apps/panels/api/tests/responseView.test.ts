import { describe, expect, test } from "bun:test";

import { responseBodyContent, responseSummary, statusVariant } from "../src/lib/responseView";
import { apiRequestLabel, formatBytes, formatMs } from "../src/lib/utils";
import type { ApiResponsePayload } from "../src/types";

// Rows mirror the native cases in crates/conn-api-client (format.rs, store.rs, response_view.rs).
describe("native response pane port", () => {
  test("formats durations and sizes as conn-api-client does", () => {
    expect([4.271, 42.5, 245.4, 999.6, 30_240, 125_000].map(formatMs)).toEqual([
      "4.27 ms",
      "42.5 ms",
      "245 ms",
      "1.00 s",
      "30.2 s",
      "2 min 5 s",
    ]);
    expect([512, 10_209, 1_572_864].map(formatBytes)).toEqual(["512 B", "9.97 KB", "1.50 MB"]);
  });

  test("labels requests by method and path", () => {
    expect(apiRequestLabel({ method: "GET", url: "https://app.test/api/users?page=2" })).toBe(
      "GET /api/users?page=2",
    );
    expect(apiRequestLabel({ method: "POST", url: "" })).toBe("POST New request");
    expect(apiRequestLabel({ method: "GET", url: "app.te" })).toBe("GET app.te");
  });

  test("summarizes, colors and describes empty and failed responses", () => {
    const base: ApiResponsePayload = {
      error: null,
      status: 204,
      statusText: "No Content",
      url: "https://app.test/",
      headers: [],
      body: "",
      bodyEncoding: "text",
      size: 0,
      truncated: false,
      durationMs: 3,
    };
    expect([200, 302, 404, 500].map(statusVariant)).toEqual([
      "success",
      "info",
      "warning",
      "error",
    ]);
    expect(responseBodyContent(base)).toEqual({
      text: "204 No Content: the response has no body.",
      empty: true,
    });
    expect(responseSummary({ ...base, error: "Failed to fetch", status: 0 })).toBeNull();
    expect(responseBodyContent({ ...base, body: '{"a":1}' }).text).toBe('{\n  "a": 1\n}');
  });
});
