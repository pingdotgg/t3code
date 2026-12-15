import * as Result from "effect/Result";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { decodeFactoryStatus, type FactoryStatus } from "../../types";
import fixture from "../../fixtures/factory-status.synthetic.json";
import { BakeoffsPanel } from "../BakeoffsPanel";

const FIXTURE = Result.getOrThrow(decodeFactoryStatus(JSON.stringify(fixture)));
const NOW = FIXTURE.capturedAt;

const html = (status: FactoryStatus) =>
  renderToStaticMarkup(<BakeoffsPanel status={status} now={NOW} />);

describe("BakeoffsPanel", () => {
  it("checklist 31: shows each bake-off brief, ten builds and judging progress", () => {
    const out = html(FIXTURE);
    expect(out).toContain("Synthetic home screen");
    expect(out).toContain("Open brief");
    expect(out).toContain("10 of 10");
    expect(out).toContain("Judging progress: 4");
    expect(html({ ...FIXTURE, bakeOffs: [] })).toContain("No bake-offs running");
    const { bakeOffs: _gone, ...withoutBakeoffs } = FIXTURE;
    expect(html(withoutBakeoffs as FactoryStatus)).toContain("Not collected yet");
  });

  it("checklist 32: shows the blind sheet pairs A and B with screenshots at 1440, 768 and 390, picks per direction and overall, and keeps the key sealed until every pick is in", () => {
    const out = html(FIXTURE);
    expect(out).toContain("Ledger");
    expect(out).toContain("A");
    expect(out).toContain("B");
    expect(out).toContain("a-1440.png");
    expect(out).toContain("b-768.png");
    expect(out).toContain("b-390.png");
    expect(out).toContain("Screenshot at 1440");
    expect(out).toContain("Choose A");
    expect(out).toContain("Choose B");
    expect(out).not.toContain("Impeccable");

    const bakeoff = FIXTURE.bakeOffs?.[0];
    if (bakeoff === undefined || bakeoff.pairs.length === 0) {
      throw new Error("The synthetic fixture needs one bake-off pair.");
    }
    const completed = {
      ...FIXTURE,
      bakeOffs: [
        {
          ...bakeoff,
          pairs: [{ ...bakeoff.pairs[0]!, pick: "a" }],
          overallPick: "Ledger",
          revealedKey: [{ direction: "Ledger", a: "Impeccable", b: "Taste" }],
        },
      ],
    } as FactoryStatus;
    const halfPicked = {
      ...completed,
      bakeOffs: [{ ...completed.bakeOffs![0]!, overallPick: null }],
    } as FactoryStatus;
    expect(html(halfPicked)).not.toContain("Impeccable");
    const revealed = html(completed);
    expect(revealed).toContain("Impeccable");
    expect(revealed).toContain("Taste");
    expect(revealed).toContain("Picked: A");
    expect(revealed).toContain("Overall: Ledger");
  });
});
