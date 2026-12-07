import { describe, expect, it } from "vite-plus/test";

import {
  approvalKindSymbol,
  approvalOptionPresentation,
  isCommandCodeDetail,
} from "./pendingApprovalPresentation.halo";

describe("pendingApprovalPresentation.halo", () => {
  it("maps each approval kind to its contextual symbol", () => {
    expect(approvalKindSymbol("command")).toBe("terminal");
    expect(approvalKindSymbol("file-change")).toBe("pencil");
    expect(approvalKindSymbol("file-read")).toBe("eye");
    expect(approvalKindSymbol("mcp-elicitation")).toBe("server.rack");
    expect(approvalKindSymbol("permission")).toBe("exclamationmark.shield");
  });

  it("maps each approval decision to its visual variant and icon", () => {
    expect(approvalOptionPresentation("accept")).toEqual({
      variant: "primary",
      icon: "checkmark.circle",
    });
    expect(approvalOptionPresentation("acceptForSession")).toEqual({
      variant: "session",
      icon: "bolt.circle",
    });
    expect(approvalOptionPresentation("acceptAlways")).toEqual({
      variant: "session",
      icon: "bolt.circle",
    });
    expect(approvalOptionPresentation("decline")).toEqual({
      variant: "danger",
      icon: "slash.circle",
    });
    expect(approvalOptionPresentation("cancel")).toEqual({
      variant: "neutral",
    });
  });

  it("only treats non-generic command details as shell code", () => {
    expect(isCommandCodeDetail("command", "git push origin main")).toBe(true);
    expect(isCommandCodeDetail("command", "Ran command")).toBe(false);
    expect(isCommandCodeDetail("command", "Run command")).toBe(false);
    expect(isCommandCodeDetail("command", "  ")).toBe(false);
    expect(isCommandCodeDetail("command", undefined)).toBe(false);
    expect(isCommandCodeDetail("file-change", "src/app.tsx")).toBe(false);
  });
});
