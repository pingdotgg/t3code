import type { SrpProjectState } from "@t3tools/contracts/srp";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSrpGeneratorThreadPrompt,
  srpBadge,
  srpPanelSummaryLines,
  srpPreflightWarningLines,
} from "./srp.ts";

const declared: SrpProjectState = {
  status: "declared",
  repositoryId: "urn:srp:example:repository:demo",
  contracts: [
    {
      identity: "urn:srp:example:contract:orders-api",
      provider: "orders-service",
      consumerCount: 2,
      compatibility: "unknown",
      paths: ["src/orders"],
    },
    {
      identity: "urn:srp:example:contract:billing-events",
      consumerCount: 0,
      compatibility: "unknown",
      paths: ["src/billing"],
    },
  ],
  unknowns: [
    {
      id: "U-1",
      question: "Who consumes billing events?",
      owner: "repository owner",
      resolutionCondition: "A consumer is found in code or declared by its owner.",
    },
  ],
  errors: [],
};

const lines = (values: ReadonlyArray<string | Parameters<typeof mSource>[0]>) =>
  values.map((value) => (typeof value === "string" ? value : mSource(value)));

describe("srpBadge", () => {
  it("counts contracts and unknowns for a declared repository", () => {
    const badge = srpBadge(declared);
    expect(badge.tone).toBe("declared");
    expect(mSource(badge.label)).toBe("SRP · 2 contracts · 1 unknown");
  });

  it("says no declaration, muted, when the repository declares nothing", () => {
    const badge = srpBadge({ status: "no-declaration", contracts: [], unknowns: [], errors: [] });
    expect(badge.tone).toBe("muted");
    expect(mSource(badge.label)).toBe("SRP · no declaration");
  });

  it("turns the tone to error when the declaration does not read cleanly", () => {
    expect(srpBadge({ ...declared, errors: ["bad manifest"] }).tone).toBe("error");
  });
});

describe("srpPanelSummaryLines", () => {
  it("lists identity, contracts with unknown compatibility, and formal unknowns", () => {
    expect(lines(srpPanelSummaryLines(declared))).toEqual([
      "Repository urn:srp:example:repository:demo",
      "urn:srp:example:contract:orders-api · provided by orders-service · compatibility unknown",
      "urn:srp:example:contract:billing-events · compatibility unknown",
      "Unknown U-1: Who consumes billing events?",
    ]);
  });

  it("explains a missing declaration and keeps server errors verbatim", () => {
    expect(
      lines(
        srpPanelSummaryLines({
          status: "no-declaration",
          contracts: [],
          unknowns: [],
          errors: ["unreadable .srp/manifest.json"],
        }),
      ),
    ).toEqual([
      "No .srp/ declaration in this repository. A generated proposal writes nothing until you approve it.",
      "unreadable .srp/manifest.json",
    ]);
  });
});

describe("srpPreflightWarningLines", () => {
  it("warns with evidence for an uncovered touched contract", () => {
    expect(
      lines(
        srpPreflightWarningLines({
          status: "declared",
          touchedContracts: ["urn:srp:example:contract:orders-api"],
          warnings: [
            {
              contract: "urn:srp:example:contract:orders-api",
              changedPath: "src/orders/api.ts",
              severity: "warning",
              evidence: "path is declared under the contract",
            },
          ],
          coveredBy: [],
        }),
      ),
    ).toEqual([
      "SRP warning (warning): src/orders/api.ts touches declared contract urn:srp:example:contract:orders-api without an approved covering System Change. path is declared under the contract",
    ]);
  });

  it("surfaces critical severity in the same warning line, never as a block", () => {
    expect(
      lines(
        srpPreflightWarningLines({
          status: "declared",
          touchedContracts: ["urn:srp:example:contract:orders-api"],
          warnings: [
            {
              contract: "urn:srp:example:contract:orders-api",
              changedPath: "src/orders/api.ts",
              severity: "critical",
              evidence: "compatibility=incompatible; still warning only, not a block",
            },
          ],
          coveredBy: [],
        }),
      ),
    ).toEqual([
      "SRP warning (critical): src/orders/api.ts touches declared contract urn:srp:example:contract:orders-api without an approved covering System Change. compatibility=incompatible; still warning only, not a block",
    ]);
  });

  it("treats a warning without severity as warning severity", () => {
    expect(
      lines(
        srpPreflightWarningLines({
          status: "declared",
          touchedContracts: ["urn:srp:example:contract:orders-api"],
          warnings: [
            {
              contract: "urn:srp:example:contract:orders-api",
              changedPath: "src/orders/api.ts",
              evidence: "path is declared under the contract",
            },
          ],
          coveredBy: [],
        }),
      )[0],
    ).toContain("SRP warning (warning):");
  });

  it("names the covering System Change instead of warning", () => {
    expect(
      lines(
        srpPreflightWarningLines({
          status: "declared",
          touchedContracts: ["urn:srp:example:contract:orders-api"],
          warnings: [],
          coveredBy: ["urn:srp:example:system-change:orders-v2"],
        }),
      ),
    ).toEqual(["SRP: touched contracts are covered by urn:srp:example:system-change:orders-v2."]);
  });

  it("stays silent without a declaration or a preflight", () => {
    expect(srpPreflightWarningLines(undefined)).toEqual([]);
    expect(
      srpPreflightWarningLines({
        status: "no-declaration",
        touchedContracts: [],
        warnings: [],
        coveredBy: [],
      }),
    ).toEqual([]);
  });
});

describe("buildSrpGeneratorThreadPrompt", () => {
  it("carries the principles and never authorizes writing .srp/", () => {
    const prompt = buildSrpGeneratorThreadPrompt({
      cwd: "/repos/demo",
      proposalFilePaths: [".srp/manifest.json", ".srp/contracts/orders-api.json"],
      unknowns: [{ id: "U-1", question: "Who consumes billing events?" }],
    });
    expect(prompt).toContain("Repository folder: /repos/demo");
    expect(prompt).toContain("- .srp/contracts/orders-api.json");
    expect(prompt).toContain("- U-1: Who consumes billing events?");
    expect(prompt).toContain("Evidence only");
    expect(prompt).toContain("Compatibility is unknown unless evidence proves it");
    expect(prompt).toContain("formal unknown");
    expect(prompt).toContain("Never write, edit or delete anything under .srp/ yourself");
    expect(prompt).toContain("explicit human approval");
    expect(prompt).toContain("Discovering is not authorizing");
  });

  it("stages intent, design, plan, execution and verification behind approval gates", () => {
    const prompt = buildSrpGeneratorThreadPrompt({
      cwd: "/repos/demo",
      proposalFilePaths: [],
      unknowns: [],
    });
    expect(prompt).toContain("stop at each human approval gate");
    expect(prompt).toContain("1. Intent:");
    expect(prompt).toContain("2. Design:");
    expect(prompt).toContain("wait for human approval before planning in detail");
    expect(prompt).toContain("3. Plan: exact file paths");
    expect(prompt).toContain("declared contracts each step affects");
    expect(prompt).toContain("verification that will prove each step");
    expect(prompt).toContain("4. Execution:");
    expect(prompt).toContain("only after explicit human approval in T3 Code");
    expect(prompt).toContain("5. Verification:");
    expect(prompt).toContain("No completion claim without that fresh evidence");
    expect(prompt).toContain("a claim, not evidence");
    expect(prompt.indexOf("1. Intent:")).toBeLessThan(prompt.indexOf("5. Verification:"));
  });

  it("is deterministic and honest when nothing is generated yet", () => {
    const input = { cwd: "/repos/demo", proposalFilePaths: [], unknowns: [] };
    expect(buildSrpGeneratorThreadPrompt(input)).toBe(buildSrpGeneratorThreadPrompt(input));
    expect(buildSrpGeneratorThreadPrompt(input)).toContain("(no proposal generated yet)");
    expect(buildSrpGeneratorThreadPrompt(input)).toContain("(none recorded yet)");
  });
});
