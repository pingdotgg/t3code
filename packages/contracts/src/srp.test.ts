import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { SrpDiffPreflight } from "./srp.ts";

const decodePreflight = Schema.decodeUnknownSync(SrpDiffPreflight);

describe("SrpDiffPreflight", () => {
  it("carries warning severity with its evidence reference", () => {
    const decoded = decodePreflight({
      status: "declared",
      touchedContracts: ["urn:srp:example:contract:orders-api"],
      warnings: [
        {
          contract: "urn:srp:example:contract:orders-api",
          changedPath: "src/orders/api.ts",
          severity: "critical",
          evidence: "declared by .srp/contracts/orders-api.json (compatibility=incompatible)",
        },
      ],
      coveredBy: [],
    });
    expect(decoded.warnings[0]?.severity).toBe("critical");
  });

  it("still decodes a payload from before severity existed", () => {
    const decoded = decodePreflight({
      status: "declared",
      touchedContracts: ["urn:srp:example:contract:orders-api"],
      warnings: [
        {
          contract: "urn:srp:example:contract:orders-api",
          changedPath: "src/orders/api.ts",
          evidence: "declared by .srp/contracts/orders-api.json",
        },
      ],
      coveredBy: [],
    });
    expect(decoded.warnings[0]?.severity).toBeUndefined();
  });

  it("rejects a severity outside warning and critical", () => {
    expect(() =>
      decodePreflight({
        status: "declared",
        touchedContracts: [],
        warnings: [
          {
            contract: "urn:srp:example:contract:orders-api",
            changedPath: "src/orders/api.ts",
            severity: "blocking",
            evidence: "declared by .srp/contracts/orders-api.json",
          },
        ],
        coveredBy: [],
      }),
    ).toThrow();
  });
});
