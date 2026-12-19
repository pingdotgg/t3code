import { BotId, EnvironmentId, IsoDateTime, type BotWithLiveState } from "@t3tools/contracts";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import type { BotWorkspaceTab } from "./botUiHelpers";
import { BotWorkspaceRightPanel } from "./BotWorkspaceRightPanel";

const testBot: BotWithLiveState = {
  id: BotId.make("bot-1"),
  name: "Release Captain",
  handle: "release-captain",
  rolePrompt: "Coordinates releases and checks.",
  identityHash: "0".repeat(64),
  avatar: { kind: "monogram", value: "RC", color: "#3b82f6" },
  preferredModelSelection: null,
  defaultRuntimeMode: null,
  assignedProjectIds: [],
  skillNames: [],
  connectedAppIds: [],
  browserProfileId: null,
  mainThreadId: null,
  memoryRoot: "/tmp/bot-1",
  createdAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
  updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
  archivedAt: null,
  activity: "idle",
  pendingApprovalsCount: 0,
  pendingQuestionsCount: 0,
  activeThreadsCount: 0,
  unreadCount: 0,
  identityDrift: true,
};

function Harness({ dir }: { readonly dir: "ltr" | "rtl" }) {
  const [activeTab, setActiveTab] = useState<BotWorkspaceTab>("threads");
  return (
    <div dir={dir} className="h-[600px] w-[420px]">
      <BotWorkspaceRightPanel
        environmentId={EnvironmentId.make("env-1")}
        bot={testBot}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        activeThreadId={null}
        onSelectThread={() => {}}
      />
    </div>
  );
}

describe("BotWorkspaceRightPanel tablist accessibility and RTL navigation", () => {
  it("wires roving tabindex, ARIA controls/labelledby, and LTR keyboard navigation", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<Harness dir="ltr" />);

    const tablist = screen.getByRole("tablist", { name: "Bot sections" });
    const tabs = Array.from(tablist.element().querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(7);

    const threadsTab = tabs[0]!;
    const memoryTab = tabs[1]!;
    const settingsTab = tabs[6]!;
    expect(threadsTab.getAttribute("aria-selected")).toBe("true");
    expect(threadsTab.tabIndex).toBe(0);
    expect(memoryTab.tabIndex).toBe(-1);

    const panel = screen.getByRole("tabpanel").element();
    expect(panel.id).toBe(threadsTab.getAttribute("aria-controls"));
    expect(panel.getAttribute("aria-labelledby")).toBe(threadsTab.id);

    threadsTab.focus();
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => {
      expect(memoryTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(memoryTab);
    });
    expect(threadsTab.tabIndex).toBe(-1);
    expect(memoryTab.tabIndex).toBe(0);
    expect(screen.getByRole("tabpanel").element().id).toBe(memoryTab.getAttribute("aria-controls"));

    await userEvent.keyboard("{End}");
    await vi.waitFor(() => {
      expect(settingsTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(settingsTab);
    });

    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => {
      expect(threadsTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(threadsTab);
    });

    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => {
      expect(settingsTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(settingsTab);
    });

    await userEvent.keyboard("{Home}");
    await vi.waitFor(() => {
      expect(threadsTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(threadsTab);
    });
  });

  it("reverses ArrowLeft/ArrowRight and places the logical start border on the right in RTL", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<Harness dir="rtl" />);

    const aside = screen.getByRole("complementary", { name: "Bot workspace panel" }).element();
    const styles = getComputedStyle(aside);
    expect(Number.parseFloat(styles.borderRightWidth)).toBeGreaterThan(0);
    expect(Number.parseFloat(styles.borderLeftWidth)).toBe(0);

    const tabs = Array.from(
      screen
        .getByRole("tablist", { name: "Bot sections" })
        .element()
        .querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    const threadsTab = tabs[0]!;
    const memoryTab = tabs[1]!;
    const settingsTab = tabs[6]!;

    threadsTab.focus();
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => {
      expect(memoryTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(memoryTab);
    });

    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => {
      expect(threadsTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(threadsTab);
    });

    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => {
      expect(settingsTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(settingsTab);
    });
  });
});
