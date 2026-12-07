import { iter8OpenCardKey, type PluginCard } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { m, type MessageResolver } from "~/i18n/messages";
import {
  claimPageAutoOpen,
  isOpenablePage,
  isPageOpenedCard,
  mergeRequestLabel,
  noteMeta,
  pageLabel,
  pageUrl,
  pipelineLabel,
  pushSummary,
  resetPageAutoOpenForTests,
  splitPath,
} from "./iter8GittyCards.logic";

describe("pageLabel", () => {
  it("shows the page path when one was captured", () => {
    expect(pageLabel("http://abc.localhost:4310", "/digest.html?tab=2")).toBe("/digest.html?tab=2");
  });

  it("falls back to the page host, port included, without a path", () => {
    expect(pageLabel("http://abc.localhost:4310", null)).toBe("abc.localhost:4310");
  });

  it("treats an empty or root path as no path", () => {
    expect(pageLabel("http://abc.localhost:4310", "")).toBe("abc.localhost:4310");
    expect(pageLabel("http://abc.localhost:4310", "/")).toBe("abc.localhost:4310");
  });

  it("returns an unparseable page as written", () => {
    expect(pageLabel("not a url", null)).toBe("not a url");
  });
});

describe("pageUrl and isOpenablePage", () => {
  it("joins the page origin and the captured path", () => {
    expect(pageUrl("http://abc.localhost:4310", "/digest.html?tab=2")).toBe(
      "http://abc.localhost:4310/digest.html?tab=2",
    );
  });

  it("opens the root when no path was captured", () => {
    expect(pageUrl("http://abc.localhost:4310", null)).toBe("http://abc.localhost:4310/");
  });

  it("does not double the slash between origin and path", () => {
    expect(pageUrl("http://abc.localhost:4310/", "/a")).toBe("http://abc.localhost:4310/a");
    expect(pageUrl("http://abc.localhost:4310", "a")).toBe("http://abc.localhost:4310/a");
  });

  it("accepts only http and https pages", () => {
    expect(isOpenablePage("http://abc.localhost:4310")).toBe(true);
    expect(isOpenablePage("https://example.com")).toBe(true);
    expect(isOpenablePage("file:///tmp/page.html")).toBe(false);
    expect(isOpenablePage("httpx://abc")).toBe(false);
    expect(isOpenablePage("")).toBe(false);
  });
});

describe("noteMeta", () => {
  it("lists the note id, author and anchor in that order", () => {
    expect(noteMeta({ id: "N7", author: "You", anchor: "Mark all read" })).toEqual([
      "Note N7",
      "You",
      "Mark all read",
    ]);
  });

  it("leaves out the anchor when there is none", () => {
    expect(noteMeta({ id: "N7", author: "You", anchor: null })).toEqual(["Note N7", "You"]);
  });

  it("leaves out a missing author and keeps the anchor", () => {
    expect(noteMeta({ id: "N8", author: null, anchor: "h1" })).toEqual(["Note N8", "h1"]);
    expect(noteMeta({ id: "N9", author: null, anchor: null })).toEqual(["Note N9"]);
  });
});

describe("pushSummary", () => {
  const batch = (state: "done" | "running" | "pending" | "failed" | "stale") => ({
    label: "batch",
    state,
    commit: null,
  });

  it("counts only done batches against all batches", () => {
    expect(
      pushSummary({ batches: [batch("done"), batch("done"), batch("running"), batch("pending")] }),
    ).toEqual({ done: 2, total: 4, verb: "Pushing", label: "2 of 4 batches" });
  });

  it("says nothing to push yet for no batches", () => {
    expect(pushSummary({ batches: [] })).toEqual({
      done: 0,
      total: 0,
      verb: "Push",
      label: "Nothing to push yet",
    });
  });

  it("says Pushed once no batch is running or pending", () => {
    expect(pushSummary({ batches: [batch("done"), batch("done")] }).verb).toBe("Pushed");
    expect(pushSummary({ batches: [batch("done"), batch("pending")] }).verb).toBe("Pushing");
  });

  it("uses the singular for one batch", () => {
    expect(pushSummary({ batches: [batch("done")] }).label).toBe("1 of 1 batch");
  });

  it("does not count failed or stale batches as done", () => {
    expect(pushSummary({ batches: [batch("failed"), batch("stale")] }).done).toBe(0);
  });
});

describe("mergeRequestLabel", () => {
  it("numbers a GitHub pull request with a hash", () => {
    expect(mergeRequestLabel({ url: "https://github.com/acme/app/pull/482", number: 482 })).toBe(
      "#482",
    );
  });

  it("numbers a GitLab merge request with a bang", () => {
    expect(
      mergeRequestLabel({
        url: "https://gitlab.com/acme/app/-/merge_requests/482",
        number: 482,
      }),
    ).toBe("!482");
  });

  it("has no label without a number", () => {
    expect(mergeRequestLabel({ url: "https://github.com/acme/app/pull/482", number: null })).toBe(
      null,
    );
  });

  it("uses a hash when the url is unknown", () => {
    expect(mergeRequestLabel({ url: null, number: 3 })).toBe("#3");
  });
});

describe("pipelineLabel", () => {
  it("has no label when there is no pipeline", () => {
    expect(pipelineLabel("none")).toBe(null);
  });

  it("names each pipeline state", () => {
    expect(pipelineLabel("running")).toBe("Pipeline running");
    expect(pipelineLabel("passed")).toBe("Pipeline passed");
    expect(pipelineLabel("failed")).toBe("Pipeline failed");
  });
});

describe("splitPath", () => {
  it("separates the folder, with its trailing slash, from the file name", () => {
    expect(splitPath("apps/web/src/App.tsx")).toEqual({ folder: "apps/web/src/", name: "App.tsx" });
  });

  it("has no folder for a bare file name", () => {
    expect(splitPath("README.md")).toEqual({ folder: "", name: "README.md" });
  });
});

describe("iter8 and gitty card copy", () => {
  const marked = ((message, variables) => `⟦${m(message, variables)}⟧`) as MessageResolver;

  it("takes its own words from the resolver and leaves note authors and anchors as written", () => {
    expect(noteMeta({ id: "N3", author: "ana", anchor: "#total" }, marked)).toEqual([
      "⟦Note N3⟧",
      "ana",
      "#total",
    ]);
    expect(pushSummary({ batches: [] }, marked)).toMatchObject({
      verb: "⟦Push⟧",
      label: "⟦Nothing to push yet⟧",
    });
    expect(pipelineLabel("running", marked)).toBe("⟦Pipeline running⟧");
    expect(pipelineLabel("none", marked)).toBeNull();
  });
});

describe("page-opened cards", () => {
  const NOW = Date.parse("2026-12-05T10:00:00.000Z");
  const url = "http://abc123.localhost:3990/";
  const card = (
    overrides: Partial<Pick<PluginCard, "id">> = {},
  ): Pick<PluginCard, "id" | "kind"> => ({
    id: `iter8.round:${iter8OpenCardKey("tool-1", url)}`,
    kind: "iter8.round",
    ...overrides,
  });
  const ago = (ms: number) => new Date(NOW - ms).toISOString();

  beforeEach(resetPageAutoOpenForTests);

  it("tells a page-opened card from a round card by its key", () => {
    expect(isPageOpenedCard(card())).toBe(true);
    expect(isPageOpenedCard(card({ id: "iter8.round:R3" }))).toBe(false);
    expect(isPageOpenedCard(card({ id: "iter8.round:note:N1" }))).toBe(false);
    expect(isPageOpenedCard(card({ id: "iter8.round:open:" }))).toBe(false);
    expect(isPageOpenedCard({ ...card(), kind: "gitty.push" })).toBe(false);
  });

  it.each([0, 1, 119_999])("opens a card whose row is %i ms old", (age) => {
    expect(claimPageAutoOpen(card(), ago(age), NOW)).toBe(true);
  });

  it.each([120_000, 120_001, 3_600_000])(
    "leaves a card whose row is %i ms old to history",
    (age) => {
      expect(claimPageAutoOpen(card(), ago(age), NOW)).toBe(false);
    },
  );

  it("does not open a card whose row time is in the future", () => {
    expect(claimPageAutoOpen(card(), ago(-1), NOW)).toBe(false);
    expect(claimPageAutoOpen(card(), ago(-5_000), NOW)).toBe(false);
  });

  it.each([undefined, "", "yesterday"])("does not open a card with row time %j", (createdAt) => {
    expect(claimPageAutoOpen(card(), createdAt, NOW)).toBe(false);
  });

  it("does not open a card whose key does not name a page", () => {
    expect(claimPageAutoOpen(card({ id: "iter8.round:R3" }), ago(0), NOW)).toBe(false);
    expect(claimPageAutoOpen(card({ id: "iter8.round:open:tool-1:" }), ago(0), NOW)).toBe(false);
  });

  it("opens each card once, however often it renders", () => {
    expect(claimPageAutoOpen(card(), ago(0), NOW)).toBe(true);
    expect(claimPageAutoOpen(card(), ago(0), NOW)).toBe(false);
    expect(
      claimPageAutoOpen(
        card({ id: `iter8.round:${iter8OpenCardKey("tool-2", url)}` }),
        ago(0),
        NOW,
      ),
    ).toBe(true);
  });

  it("does not spend the one open on a card that was too old", () => {
    expect(claimPageAutoOpen(card(), ago(300_000), NOW)).toBe(false);
    expect(claimPageAutoOpen(card(), ago(0), NOW)).toBe(true);
  });
});
