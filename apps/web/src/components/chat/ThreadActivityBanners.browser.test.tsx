import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { goalNowItem } from "./ThreadActivityBanners";

const goalActions = (driver: "codex" | "claudeAgent") =>
  goalNowItem({
    threadId: ThreadId.make("thread-1"),
    goal: { objective: "Ship the feature", status: "active" },
    driver: ProviderDriverKind.make(driver),
    isWorking: false,
    onSendCommand: async () => {},
  }).actions;

describe("goalNowItem", () => {
  it("offers Resume for an idle active goal only where the provider can resume it", async () => {
    {
      await using screen = await render(<>{goalActions("codex")}</>);
      expect(screen.container.textContent).toBe("Resume·Clear");
    }
    await using screen = await render(<>{goalActions("claudeAgent")}</>);
    expect(screen.container.textContent).toBe("Clear");
  });
});
