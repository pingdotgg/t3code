// oxlint-disable effecttsgo/node-builtin-import -- reads a committed synthetic fixture.
import * as NodeFS from "node:fs";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { decodeFactoryStatus } from "../../types";
import { needsYouItems } from "./needsYouItems";

const status = Result.getOrThrowWith(
  decodeFactoryStatus(
    NodeFS.readFileSync(
      new URL("../../fixtures/factory-status.synthetic.json", import.meta.url),
      "utf8",
    ),
  ),
  () => new Error("The synthetic fixture does not fit the factory status contract."),
);

describe("needsYouItems", () => {
  it("checklist 28: collects decisions, crew sign-ins and top-ups, and blocked jobs", () => {
    const result = needsYouItems(status);

    expect(result.items.map((item) => item.kind)).toEqual(
      expect.arrayContaining(["decision", "top-up", "blocked"]),
    );
    expect(result.items.find((item) => item.kind === "decision")?.choices).toEqual([
      "Provider A",
      "Provider B",
    ]);
    expect(result.items.find((item) => item.kind === "top-up")?.href).toBe("https://opencode.ai/");
    expect(result.items.some((item) => item.id === "worker:7c42f0d8e61a")).toBe(true);
  });

  it("checklist 29: returns the shared count and first item and uses only the vendor allowlist", () => {
    const result = needsYouItems(status);
    const unknownCrewStatus = {
      ...status,
      crews: status.crews.map((crew) =>
        crew.id === "opencode" ? { ...crew, id: "unknown-provider" } : crew,
      ),
    };

    expect(result.count).toBe(result.items.length);
    expect(result.firstItem).toBe(result.items[0]);
    expect(
      needsYouItems(unknownCrewStatus).items.find((item) => item.kind === "top-up")?.href,
    ).toBeNull();
  });

  it("checklist 30: marks failed sources and omitted workers as incomplete and capped", () => {
    const result = needsYouItems({
      ...status,
      sources: {
        ...status.sources,
        workers: { ...status.sources.workers, ok: false },
      },
      omitted: { ...status.omitted, workers: 1 },
    });

    expect(result.incompleteSources).toBe(true);
    expect(result.capped).toBe(true);
  });
});
