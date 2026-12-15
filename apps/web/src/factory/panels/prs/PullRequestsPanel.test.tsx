import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import fixture from "../../fixtures/factory-status.synthetic.json";
import type { FactoryStatus } from "../../types";
import { PullRequestsPanel } from "../PullRequestsPanel";
import { mergeWindow, waveRows } from "./data";

const status = fixture as unknown as FactoryStatus;
const now = status.capturedAt;
const html = (next: FactoryStatus) =>
  renderToStaticMarkup(<PullRequestsPanel status={next} now={now} />);
const without = (key: "mergeQueue" | "migrations" | "runner"): FactoryStatus => {
  const { [key]: _gone, ...rest } = status;
  return rest as FactoryStatus;
};

describe("PullRequestsPanel", () => {
  it("checklist 23: lists open pull requests per project with gates and age", () => {
    const out = html(status);
    expect(out).toContain("Synthetic ledger panel");
    expect(out).not.toContain("Synthetic route shell</span>");
    expect(out).toContain("Verdict");
    expect(out).toContain("opened");
  });

  it("checklist 23: says Not collected yet when gates are missing, and flags an unreadable source", () => {
    const project = status.projects[0]!;
    const [first] = project.pullRequests;
    const { gates: _g, ...bare } = first!;
    const next = {
      ...status,
      projects: [
        {
          ...project,
          source: { ok: false, at: now, errorCategory: "failed" as const },
          pullRequests: [bare, ...project.pullRequests.slice(1)],
        },
        ...status.projects.slice(1),
      ],
    } as FactoryStatus;
    const out = html(next);
    expect(out).toContain("Not collected yet");
    expect(out).toContain("could not be read");
  });

  it("checklist 24: counts merges over 14 days and PRs by wave from the arrays", () => {
    const project = status.projects[0]!;
    const days = mergeWindow(project, now);
    expect(days).toHaveLength(14);
    expect(days.reduce((sum, { count }) => sum + count, 0)).toBe(
      project.mergesByDay.reduce((sum, { count }) => sum + count, 0),
    );
    expect(waveRows(project).map(({ wave }) => wave)).toEqual([1, 2]);
    expect(html(status)).toContain("<svg");
  });

  it("checklist 25: shows the queue in order, marks the spine, and explains a red main", () => {
    const out = html(status);
    expect(out).toContain("Touches the spine");
    expect(out).toContain("Main is red");
    expect(out).toContain(status.mergeQueue!.stoppedBecause!);
    expect(html(without("mergeQueue"))).toContain("Not collected yet");
  });

  it("checklist 26: shows migration steps and not-yet stamps", () => {
    const out = html(status);
    expect(out).toContain("synthetic_add_rows");
    expect(out).toContain("Backup taken");
    expect(out).toContain("Not yet");
    expect(html(without("migrations"))).toContain("Not collected yet");
  });

  it("checklist 27: shows runner state and the CI and local check per open PR", () => {
    const out = html(status);
    expect(out).toContain("Studio runner");
    expect(out).toContain("Online");
    expect(out).toContain("Local check");
    expect(out).toContain("Failing");
    expect(out).toContain("Running");
    expect(out).toContain('<dd class="">Pass</dd>');
    expect(html(without("runner"))).toContain("Not collected yet");
  });

  it("checklist 24: an empty window is Not collected yet unless the source confirms it", () => {
    const project = status.projects[0]!;
    const make = (ok: boolean): FactoryStatus =>
      ({
        ...status,
        sources: { ...status.sources, pullRequests: { ...status.sources.pullRequests, ok } },
        projects: [
          {
            ...project,
            mergesByDay: [],
            source: { ok, at: now, errorCategory: ok ? null : "failed" },
          },
        ],
      }) as FactoryStatus;
    expect(html(make(false))).toContain("Not collected yet");
    expect(html(make(true))).toContain("0 merged in 14 days");
  });

  it("checklist 24: the bar chart has a text table of day and count", () => {
    const out = html(status);
    expect(out).toContain('<table class="sr-only">');
    expect(out).toContain('<th scope="row">2025-12-14</th><td>1</td>');
  });

  it("checklist 25: marks a reading older than ten minutes as stale and never uses theme red", () => {
    const later = renderToStaticMarkup(
      <PullRequestsPanel status={status} now={now + 11 * 60_000} />,
    );
    expect(later).toContain("Stale");
    expect(html(status)).not.toContain("Stale");
    expect(later).not.toContain("error-foreground");
  });
});
