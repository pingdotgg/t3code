import { describe, expect, it } from "vite-plus/test";

import { formatSpecDraft, specDraftStorageKey, EMPTY_SPEC_DRAFT } from "./specDraft";

describe("checklist 33: Spec chat and house format", () => {
  it("formats all six house format sections", () => {
    expect(
      formatSpecDraft({
        goal: "Deliver the route",
        audience: "The foreman",
        inScope: "The panel",
        outOfScope: "The server",
        acceptance: "The panel renders",
        risks: "Stale data",
      }),
    ).toBe(
      "Goal\nDeliver the route\n\nWho it's for\nThe foreman\n\nIn scope\nThe panel\n\nOut of scope\nThe server\n\nAcceptance checks\nThe panel renders\n\nRisks\nStale data",
    );
  });

  it("uses a project-specific draft key", () => {
    expect(specDraftStorageKey("project/one")).toBe(
      "infinitearch:factory:spec-draft:project%2Fone",
    );
  });

  it("provides an empty template", () => {
    expect(Object.values(EMPTY_SPEC_DRAFT).every((value) => value === "")).toBe(true);
  });
});

describe("checklist 34: Save specs and send to Foreman", () => {
  it("does not add a send prefix in the saved house format", () => {
    expect(formatSpecDraft(EMPTY_SPEC_DRAFT)).not.toContain("Plan it");
  });
});
