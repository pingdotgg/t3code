import type { EnvironmentId, KinWidget } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { kinCardView } from "./kinCardPresentation.ts";

describe("kinCardView approval", () => {
  const widget = (overrides: Record<string, unknown>) =>
    ({
      orgId: "kin-default",
      chatId: "chat",
      widgetId: "kin-approval:act_1",
      messageId: "kin-approval:act_1",
      widgetClass: "native",
      type: "approval",
      revision: 2,
      state: { actionId: "act_1", revision: 0, state: "awaiting_approval" },
      source: null,
      feed: null,
      awaiting: [],
      pinnedAt: null,
      closedAt: null,
      updatedAt: "2026-11-10T09:00:00.000Z",
      ...overrides,
    }) as unknown as KinWidget;
  const view = (w: KinWidget) => kinCardView(w, "env" as EnvironmentId, () => true);

  it("reads only a server card whose id names its action", () => {
    expect(view(widget({}))).toEqual({
      kind: "approval",
      approval: { actionId: "act_1", state: "awaiting_approval", closed: false, revision: 2 },
    });
    expect(view(widget({ state: { actionId: "act_2" } })).kind).toBe("unknown");
    expect(view(widget({ widgetId: "w1" })).kind).toBe("unknown");
  });
});
