import { ProblemReportError } from "@t3tools/contracts/problemReports";
import { describe, expect, it } from "vite-plus/test";

import { problemReportFailureMessage, problemReportRowState } from "./problemReports.ts";

describe("problemReportRowState", () => {
  it("hides on a server without the capability, even with the setting on", () => {
    expect(problemReportRowState(undefined, true)).toBe("hidden");
    expect(problemReportRowState(false, true)).toBe("hidden");
  });

  it("follows the setting on a server with the capability", () => {
    expect(problemReportRowState(true, false)).toBe("off");
    expect(problemReportRowState(true, true)).toBe("ready");
  });
});

describe("problemReportFailureMessage", () => {
  it("shows the server's explanation", () => {
    const error = new ProblemReportError({ reason: "not-connected" });
    expect(problemReportFailureMessage(error)).toBe(error.message);
  });

  it("has words for a failure without one", () => {
    expect(problemReportFailureMessage(null)).toBe("The report could not be sent. Try again.");
  });
});
