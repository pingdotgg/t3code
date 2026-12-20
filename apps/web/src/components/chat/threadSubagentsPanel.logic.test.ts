import { describe, expect, it } from "vite-plus/test";

import { panelSubagentPreview } from "./threadSubagentsPanel.logic";

describe("panelSubagentPreview", () => {
  it("keeps fenced code as written and drops the fence", () => {
    expect(
      panelSubagentPreview({
        status: "completed",
        result: "```diff\n- enabled: false\n+ enabled: true\n```",
      }),
    ).toBe("- enabled: false + enabled: true");
    expect(
      panelSubagentPreview({ status: "running", progress: '```python\nprint("_id_")\n```' }),
    ).toBe('print("_id_")');
  });

  it("drops the model notice and falls back to the latest reply", () => {
    const notice = "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.";
    expect(
      panelSubagentPreview({ status: "completed", result: `${notice}\n\n**All** steps passed.` }),
    ).toBe("All steps passed.");
    expect(panelSubagentPreview({ status: "completed", result: notice })).toBe(notice);
    expect(panelSubagentPreview({ status: "running" }, "Run:\n```sh\nls\n```")).toBe("Run: ls");
    expect(panelSubagentPreview(null)).toBeNull();
  });
});
