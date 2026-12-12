import { describe, expect, it } from "vite-plus/test";

import { subagentRowPreview } from "./threadSubagentsPanel.logic";

describe("subagentRowPreview", () => {
  it("keeps glob asterisks while reading Markdown", () => {
    expect(
      subagentRowPreview({
        status: "completed",
        result: "Matched `src/**/*.ts` and **all** tests",
      }),
    ).toBe("Matched src/**/*.ts and all tests");
  });

  it("drops the model notice before treating the result as the ended placeholder", () => {
    const notice = "Requested model a; the provider reported running b.\n\n";
    expect(
      subagentRowPreview({
        status: "completed",
        result: `${notice}Child task ended with status completed`,
      }),
    ).toBeNull();
    expect(subagentRowPreview({ status: "completed", result: `${notice}Done` })).toBe("Done");
  });
});
