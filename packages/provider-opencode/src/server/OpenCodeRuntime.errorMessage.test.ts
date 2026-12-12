import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import { OpenCodeRuntimeError } from "./OpenCodeRuntime.ts";
import { OpenCodeProbeError } from "./status.ts";

describe("OpenCode error messages", () => {
  it("surfaces detail in OpenCodeRuntimeError.message", () => {
    const error = new OpenCodeRuntimeError({
      operation: "model.list",
      detail: "HTTP 500 GET http://127.0.0.1:45307/api/model",
    });
    NodeAssert.equal(error.message, "HTTP 500 GET http://127.0.0.1:45307/api/model");
  });

  it("surfaces detail in OpenCodeProbeError.message", () => {
    const error = new OpenCodeProbeError({
      detail: "version probe timed out",
    });
    NodeAssert.equal(error.message, "version probe timed out");
  });
});
