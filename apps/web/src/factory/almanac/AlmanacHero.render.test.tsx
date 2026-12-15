import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { emptyStatus } from "../emptyStatus";
import synthetic from "../fixtures/factory-status.synthetic.json";
import type { FactoryStatus } from "../types";
import { AlmanacHero } from "./AlmanacHero";

const status = {
  ...(synthetic as unknown as FactoryStatus),
  omitted: { ...(synthetic as unknown as FactoryStatus).omitted, workers: 0 },
};
const now = Date.UTC(2026, 11, 15, 18, 0);
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");

describe("AlmanacHero render", () => {
  it("shows the date and the conditions sentence", () => {
    const out = text(renderToStaticMarkup(<AlmanacHero status={status} now={now} />));
    expect(out).toContain("December 15, 2026");
    expect(out).toMatch(/1 crew live.*1 crew capped.*3 jobs building/);
  });

  it("puts the Needs you count and first item ahead of anything else in the hero", () => {
    const item = { kind: "decision", project: null, since: now, choices: [], url: null };
    const needsYou = [
      { ...item, key: "a", title: "Approve the plan" },
      { ...item, key: "b", title: "Second" },
    ] as unknown as NonNullable<FactoryStatus["needsYou"]>;
    const html = renderToStaticMarkup(<AlmanacHero status={{ ...status, needsYou }} now={now} />);
    const out = text(html);
    expect(out).toContain("Approve the plan");
    expect(out).toContain("and 1 more");
    expect(html).toContain('href="#needs-you"');
  });

  it("says so when Needs you was not collected", () => {
    const { needsYou: _omit, ...rest } = status;
    const out = text(renderToStaticMarkup(<AlmanacHero status={rest} now={now} />));
    expect(out).toContain("Not collected yet");
  });

  it("renders with the empty status and claims nothing it did not read", () => {
    const out = text(renderToStaticMarkup(<AlmanacHero status={emptyStatus} now={now} />));
    expect(out).toContain("December 15, 2026");
    expect(out).toContain("jobs building: Not collected yet");
    expect(out).toContain("Needs youNot collected yet");
    expect(out).not.toMatch(/All quiet|Nothing needs you|0 jobs/);
  });

  it("does not carry the tagline; the page header owns it once", () => {
    expect(renderToStaticMarkup(<AlmanacHero status={status} now={now} />)).not.toContain(
      "Every arch opens",
    );
  });
});
