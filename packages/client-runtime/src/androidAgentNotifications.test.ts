import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { androidAgentNotificationLabels } from "./androidAgentNotifications.ts";

describe("androidAgentNotificationLabels", () => {
  it("keeps the English source copy and native count placeholders by default", () => {
    const labels = androidAgentNotificationLabels(mSource);

    expect(labels["channel.alerts"]).toBe("Agent alerts");
    expect(labels["channel.activity"]).toBe("Ongoing agent activity");
    expect(labels["channel.updates"]).toBe("Agent updates");
    expect(labels["status.Working"]).toBe("Working");
    expect(labels["status.Approval"]).toBe("Approval");
    expect(labels["action.open"]).toBe("Open");
    expect(labels["action.approve"]).toBe("Approve");
    expect(labels["action.dismiss"]).toBe("Dismiss");
    expect(labels["chip.approval"]).toBe("Approve");
    expect(labels["summary.needsYou"]).toBe("1 needs you");
    expect(labels["summary.needYou"]).toBe("{count} need you");
    expect(labels["summary.working"]).toBe("{count} working");
    expect(labels["summary.activeAgents"]).toBe("{count} active agents");
    expect(labels["summary.agentsNeedAttention"]).toBe("{count} agents need attention");
  });
});
