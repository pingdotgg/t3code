import { describe, expect, it } from "vite-plus/test";

import {
  menuBarPanelAction,
  menuBarPanelHtml,
  menuBarProjectKey,
  menuBarTitle,
  nextUnseenFinished,
} from "./menuBarPanel.ts";

type Status = "working" | "attention" | "failed" | "completed" | "idle" | "offline";
const project = (name: string, status: Status) => ({ name, status, label: status });

describe("menu bar alerts", () => {
  it("marks projects that finish while you are away until the dropdown is opened", () => {
    const working = [
      project("api", "working"),
      project("web", "attention"),
      project("docs", "idle"),
    ];
    const before = new Map(working.map((item) => [menuBarProjectKey(item), item.status]));
    const after = [
      project("api", "completed"),
      project("web", "failed"),
      project("docs", "completed"),
    ];
    const unseen = nextUnseenFinished(before, new Set(), after);
    expect([...unseen].toSorted()).toEqual(
      [menuBarProjectKey(after[0]!), menuBarProjectKey(after[1]!)].toSorted(),
    );

    const settled = new Map(after.map((item) => [menuBarProjectKey(item), item.status]));
    expect(nextUnseenFinished(settled, unseen, after)).toEqual(unseen);
    expect(nextUnseenFinished(settled, unseen, [project("api", "working")]).size).toBe(0);
  });

  it("summarizes what needs you before what is done or running", () => {
    expect(menuBarTitle([project("api", "working")], 0)).toBe("T3 Code · 1 working");
    expect(menuBarTitle([project("api", "working"), project("web", "attention")], 2)).toBe(
      "T3 Code · 1 needs you · 2 done",
    );
    expect(menuBarTitle([project("a", "attention"), project("b", "attention")], 0)).toBe(
      "T3 Code · 2 need you",
    );
    expect(menuBarTitle([project("api", "idle")], 0)).toBe("T3 Code");
  });
});

describe("menu bar panel", () => {
  it("combines every provider's limits into one card, with percentages", () => {
    const html = menuBarPanelHtml({
      items: [
        {
          label: "5-hour",
          group: "Claude",
          usedPercent: 23.4,
          reset: "Resets in 2h 10m",
          action: "open-usage",
        },
        {
          label: "Weekly",
          group: "Claude",
          usedPercent: 91,
          reset: "Resets in 6d 19h",
          action: "open-usage",
        },
        { label: "5-hour", group: "Codex", usedPercent: 4, action: "open-usage" },
        { label: "Weekly", group: "Codex", usedPercent: 77, action: "open-usage" },
        {
          label: "Usage stop line",
          section: "ceiling",
          value: "80%",
          action: "open-scheduled-tasks",
        },
      ],
    });
    expect(html.split('class="card limits"')).toHaveLength(2);
    const cards = html.split('class="provider"').slice(1);
    expect(cards.map((card) => card.match(/class="provider-name">([^<]*)/)?.[1])).toEqual([
      "Claude",
      "Codex",
    ]);
    expect(cards[0]!.match(/class="pct">(\d+)%/g)).toEqual(['class="pct">23%', 'class="pct">91%']);
    expect(cards[0]).toContain(">6d 19h<");
    expect(cards[0]).toContain('data-level="high"');
    expect(cards[1]).toContain('data-level="mid"');
    expect(html).toContain("Usage stop line");
  });

  it("links a project row to its thread and turns that link into a menu action", () => {
    const html = menuBarPanelHtml({
      items: [],
      projects: [
        {
          ...project("api", "working"),
          target: { environmentId: "env/1", threadId: "thread 1" },
        },
        project("web", "idle"),
      ],
    });
    const hrefs = [...html.matchAll(/href="https:\/\/t3-menu\.invalid\/([^"]*)"/g)].map(
      (match) => match[1],
    );
    expect(hrefs).toContain("open-thread/env%2F1/thread%201");
    expect(hrefs).toContain("open-app");

    const pathname = new URL("https://t3-menu.invalid/open-thread/env%2F1/thread%201").pathname;
    expect(menuBarPanelAction(pathname)).toBe("open-thread:env%2F1/thread%201");
    expect(menuBarPanelAction("/open-usage")).toBe("open-usage");
    expect(menuBarPanelAction("/open-thread/env")).toBeNull();
    expect(menuBarPanelAction("/quit")).toBeNull();
  });
});
