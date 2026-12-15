import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import type { FactoryStatus } from "../../types";
import synthetic from "../../fixtures/factory-status.synthetic.json";
import { GatesPanel } from "../GatesPanel";
import { gateRows, reviewerLoad } from "./derive";

const base = synthetic as unknown as FactoryStatus;
const { seats: _seats, ...noSeats } = base;
const render = (status: FactoryStatus) =>
  renderToStaticMarkup(<GatesPanel status={status} now={base.capturedAt} />);

const withPull = (pull: Record<string, unknown>): FactoryStatus => ({
  ...noSeats,
  projects: [
    {
      ...base.projects[0]!,
      pullRequests: [
        {
          number: 1,
          title: "Synthetic",
          state: "open",
          draft: false,
          branch: "b",
          wave: 1,
          createdAt: 1,
          mergedAt: null,
          ...pull,
        } as never,
      ],
    },
  ],
});

describe("GatesPanel", () => {
  it("checklist 20: shows both families and flags a same-family review", () => {
    const same = render(withPull({ builderFamily: "grok", reviewerFamily: "Grok" }));
    expect(same).toContain("Same family review");
    expect(same).toContain("text-red-800");
    const apart = render(withPull({ builderFamily: "grok", reviewerFamily: "claude" }));
    expect(apart).not.toContain("Same family review");
    expect(apart).toContain("grok");
    expect(apart).toContain("claude");
    expect(gateRows(withPull({ builderFamily: "grok" }))[0]?.sameFamily).toBeNull();
  });

  it("checklist 21: stamps the four gates, NA quiet, and never invents missing gates", () => {
    const html = render(
      withPull({
        gates: { verdict: "pass", security: "block", design: "not-needed", qa: "fail" },
      }),
    );
    for (const word of ["VERDICT", "PASS", "SECURITY", "BLOCK", "DESIGN", "NA", "QA", "FAIL"]) {
      expect(html).toContain(word);
    }
    expect(render(withPull({}))).toContain("Not collected yet");
  });

  it("checklist 22: counts pending reviews per reviewer seat, else not collected", () => {
    const status = withPull({
      builderFamily: "grok",
      reviewerFamily: "claude",
      gates: { verdict: "pending", security: "pending", design: "pending", qa: "pending" },
    });
    const seated = {
      ...status,
      sources: { ...base.sources, pullRequests: { ...base.sources.pullRequests, ok: true } },
      seats: [
        {
          id: "reviewer-a",
          name: "Reviewer A",
          crew: "claude",
          model: "m",
          agentKey: null,
          workerKey: null,
        },
      ],
    } as FactoryStatus;
    const [a, b] = reviewerLoad(seated);
    expect(a?.waiting).toBe(1);
    expect(b?.waiting).toBeNull();
    expect(reviewerLoad(base)[0]?.waiting).toBe(2);
    expect(render(seated)).toContain("Not collected yet");
  });

  it("shows an empty state", () => {
    expect(
      render({
        ...base,
        sources: { ...base.sources, pullRequests: { ...base.sources.pullRequests, ok: true } },
        projects: [],
      }),
    ).toContain("No pull requests");
  });
});
