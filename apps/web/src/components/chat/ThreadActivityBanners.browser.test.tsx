import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { goalNowItem } from "./ThreadActivityBanners";

const goalActions = (supportsGoalResume: boolean) =>
  goalNowItem({
    threadId: ThreadId.make("thread-1"),
    goal: { objective: "Ship the feature", status: "active" },
    supportsGoalResume,
    isWorking: false,
    onSendCommand: async () => {},
  }).actions;

describe("goalNowItem", () => {
  it("offers Resume for an idle active goal only where the provider accepts /goal resume", async () => {
    {
      await using screen = await render(<>{goalActions(true)}</>);
      expect(screen.container.textContent).toBe("Resume·Clear");
    }
    await using screen = await render(<>{goalActions(false)}</>);
    expect(screen.container.textContent).toBe("Clear");
  });
});
