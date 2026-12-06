import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { offersScratchDraftEnvironment } from "./useLogicalProjectEnvironments";

const active = "active" as EnvironmentId;
const other = "other" as EnvironmentId;

describe("offersScratchDraftEnvironment", () => {
  it("offers every connected machine, even one that has not reported a scratch root", () => {
    expect(
      offersScratchDraftEnvironment(
        { environmentId: other, connection: { phase: "connected" } },
        active,
      ),
    ).toBe(true);
  });

  it("keeps the draft's own machine and drops other disconnected machines", () => {
    expect(
      offersScratchDraftEnvironment(
        { environmentId: active, connection: { phase: "reconnecting" } },
        active,
      ),
    ).toBe(true);
    expect(
      offersScratchDraftEnvironment(
        { environmentId: other, connection: { phase: "reconnecting" } },
        active,
      ),
    ).toBe(false);
  });
});
