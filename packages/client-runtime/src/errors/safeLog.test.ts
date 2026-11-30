import { describe, expect, it } from "vite-plus/test";

import { safeErrorLogAttributes } from "./safeLog.ts";

describe("safeErrorLogAttributes", () => {
  it("keeps correlation and stack frames without serializing messages or nested causes", () => {
    const cause = Object.assign(new Error("nested-cause-secret-sentinel"), {
      traceId: "trace-safe-123",
    });
    const error = Object.assign(new Error("outer-error-secret-sentinel", { cause }), {
      _tag: "ProjectRemovalError",
    });
    error.stack = [
      "ProjectRemovalError: outer-error-secret-sentinel",
      "    at removeProject (https://user:password@example.com/project.ts?token=secret#fragment)",
      "    at loadSettings (http://localhost:5173/src/useSettings.ts?t=1730700000000:162:7)",
      "removeAll@https://example.com/app.js?token=secret:12:5",
    ].join("\n");

    const attributes = safeErrorLogAttributes(error);

    expect(attributes).toMatchObject({
      errorType: "error",
      errorName: "Error",
      errorTag: "ProjectRemovalError",
      traceId: "trace-safe-123",
      stack: [
        "    at removeProject (https://example.com/project.ts)",
        "    at loadSettings (http://localhost:5173/src/useSettings.ts:162:7)",
        "removeAll@https://example.com/app.js:12:5",
      ].join("\n"),
    });
    const diagnosticText = Object.values(attributes).map(String).join("\n");
    expect(diagnosticText).not.toContain("outer-error-secret-sentinel");
    expect(diagnosticText).not.toContain("nested-cause-secret-sentinel");
    expect(diagnosticText).not.toContain("user:password");
    expect(diagnosticText).not.toContain("token=secret");
  });

  it("keeps anonymous and top-level Gecko and WebKit frames", () => {
    const error = new Error("boom");
    error.stack = [
      "removeAll@https://example.com/app.js:12:5",
      "@https://example.com/app.js?token=secret:40:9",
      "global code@https://example.com/app.js:1:1",
      "module code@https://example.com/app.js:2:2",
      "async*run@https://example.com/app.js:3:3",
      "secret message text@https://example.com/app.js:4:4",
    ].join("\n");

    expect(safeErrorLogAttributes(error).stack).toBe(
      [
        "removeAll@https://example.com/app.js:12:5",
        "@https://example.com/app.js:40:9",
        "global code@https://example.com/app.js:1:1",
        "module code@https://example.com/app.js:2:2",
        "async*run@https://example.com/app.js:3:3",
      ].join("\n"),
    );
  });

  it("redacts the whole location of Gecko and WebKit frames", () => {
    const error = new Error("boom");
    error.stack = [
      "@https://example.com/a(b).js?token=secret#frag:7:3",
      "run@https://user:password@example.com/app.js?token=secret line 2 > eval:1:1",
    ].join("\n");

    const stack = safeErrorLogAttributes(error).stack;

    expect(stack).toBe(
      ["@https://example.com/a(b).js:7:3", "run@https://example.com/app.js line 2 > eval:1:1"].join(
        "\n",
      ),
    );
  });

  it("redacts URLs in the function name of Gecko and WebKit frames", () => {
    const error = new Error("boom");
    error.stack = "https://example.com/fn?token=secret@https://example.com/app.js:1:1";

    expect(safeErrorLogAttributes(error).stack).toBe(
      "https://example.com/fn@https://example.com/app.js:1:1",
    );
  });

  it("does not trust arbitrary object messages or tags", () => {
    const attributes = safeErrorLogAttributes({
      _tag: "payload-secret-sentinel",
      message: "message-secret-sentinel",
      cause: { traceId: "trace id with unsafe whitespace" },
    });

    expect(attributes).toEqual({ errorType: "object" });
  });
});
