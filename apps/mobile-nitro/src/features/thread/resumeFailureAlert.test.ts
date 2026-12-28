import { describe, expect, it } from "vite-plus/test";

import { resumeFailureAlertMessage } from "./resumeFailureAlert.ts";

describe("resumeFailureAlertMessage", () => {
  it("keeps a delayed Resume failure tied to the thread that started it", () => {
    expect(resumeFailureAlertMessage("Fix the login flow", "The provider refused to resume.")).toBe(
      "Fix the login flow\n\nThe provider refused to resume.",
    );
  });
});
