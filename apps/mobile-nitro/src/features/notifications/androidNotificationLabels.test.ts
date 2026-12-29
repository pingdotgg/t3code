import { androidAgentNotificationLabels } from "@t3tools/client-runtime/android-agent-notifications";
import { afterEach, describe, expect, it } from "vite-plus/test";

import "../../platform/intlPolyfills.ts";
import { applyLanguage, m } from "../../i18n/messages.ts";

describe("Android agent notification labels", () => {
  afterEach(async () => {
    await applyLanguage("en", []);
  });

  it("resolves natural Simplified Chinese copy from the shared mobile catalog", async () => {
    await applyLanguage("zh", []);
    const labels = androidAgentNotificationLabels(m);

    expect(labels["channel.alerts"]).toBe("智能体提醒");
    expect(labels["channel.activity"]).toBe("进行中的智能体活动");
    expect(labels["channel.updates"]).toBe("智能体更新");
    expect(labels["status.Working"]).toBe("工作中");
    expect(labels["status.Approval"]).toBe("待审批");
    expect(labels["status.Input"]).toBe("待回复");
    expect(labels["action.open"]).toBe("打开");
    expect(labels["action.approve"]).toBe("查看审批");
    expect(labels["action.answer"]).toBe("回复");
    expect(labels["action.dismiss"]).toBe("忽略");
    expect(labels["chip.approval"]).toBe("待审批");
    expect(labels["chip.input"]).toBe("待回复");
    expect(labels["summary.needsYou"]).toBe("1 项待处理");
    expect(labels["summary.needYou"]).toBe("{count} 项待处理");
    expect(labels["summary.working"]).toBe("{count} 个智能体正在工作");
    expect(labels["summary.finishedFailed"]).toBe("已结束，{count} 个失败");
    expect(labels["summary.agentsFinished"]).toBe("{count} 个智能体已完成");
    expect(labels["summary.agentsNeedAttention"]).toBe("{count} 个智能体需要关注");
  });
});
