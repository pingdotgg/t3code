import { describe, expect, it } from "vite-plus/test";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";

import { partitionApprovalOptions, resolveApprovalOptionTone } from "./approvalOptions";

describe("PendingApprovalCard helpers", () => {
  it("separates approve options from decline for the inline redirect dock", () => {
    const options: ReadonlyArray<ProviderApprovalOption> = [
      { decision: "accept", label: "Allow once" },
      { decision: "acceptForSession", label: "Allow session" },
      { decision: "decline", label: "Decline" },
    ];
    const { approveOptions, declineOption } = partitionApprovalOptions(options);
    expect(approveOptions.map((o) => o.decision)).toEqual(["accept", "acceptForSession"]);
    expect(declineOption?.decision).toBe("decline");
  });

  it("highlights Allow session as primary when paired 2-up with Allow once", () => {
    const allowOnce: ProviderApprovalOption = { decision: "accept", label: "Allow once" };
    const allowSession: ProviderApprovalOption = {
      decision: "acceptForSession",
      label: "Allow session",
    };
    expect(resolveApprovalOptionTone(allowOnce, 2)).toBe("secondary");
    expect(resolveApprovalOptionTone(allowSession, 2)).toBe("primary");
    expect(resolveApprovalOptionTone(allowOnce, 1)).toBe("primary");
  });
});
