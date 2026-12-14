import { describe, expect, it } from "vite-plus/test";
import { translateUi } from "./uiLocale.ts";

describe("UI translations", () => {
  it("switches both ways without translating missing messages or user content", () => {
    expect(translateUi("zh-CN", "Appearance")).toBe("外观");
    expect(translateUi("zh-CN", "Custom (OpenAI-compatible)")).toBe("自定义（兼容 OpenAI）");
    expect(translateUi("en", "Appearance")).toBe("Appearance");
    expect(translateUi("zh-CN", "my-project <script> & gpt-6")).toBe("my-project <script> & gpt-6");
    expect(translateUi("zh-CN", "Untranslated new feature")).toBe("Untranslated new feature");
    expect(translateUi("zh-CN", "")).toBe("");
  });

  it.each([
    ["Authenticated", "已认证"],
    ["Source control providers", "代码托管平台"],
    ["Wait for the full response", "等待完整回复"],
    ["Open command palette", "打开命令面板"],
    ["Search models...", "搜索模型…"],
    ["Summary", "摘要"],
    ["Timeline", "时间线"],
    ["Reviewers", "评审人"],
    ["Description", "描述"],
    ["Merge", "合并"],
    ["Check out", "检出"],
    ["Reviewing", "待我评审"],
    ["Newest first", "最新优先"],
    ["Needs approval", "需要批准"],
    ["Needs your input", "需要你输入"],
    ["Stopped", "已停止"],
    ["Add project script", "添加项目脚本"],
    ["The environment credential is invalid.", "环境配对凭据无效。"],
    ["Turn diffs and worktree changes", "本轮差异与工作树变更"],
    ["Mixed · Set off", "部分开启 · 全部关闭"],
    [
      "Couldn’t list microphones. The system default still works.",
      "无法列出麦克风，仍可使用系统默认设备。",
    ],
    ["Pop out into window", "弹出到独立窗口"],
    ["Return to main window", "返回主窗口"],
    ["Working section", "进行中分组"],
    [
      "Fold working and monitoring threads into a Working section. They return to the top of the list when they need you. While this is on, active threads are ordered by time and cannot be moved.",
      "将正在工作和监控中的会话收进进行中分组。需要你处理时，它们会回到列表顶部。开启后，活动会话按时间排序，无法手动移动。",
    ],
  ])("translates settings and action text: %s", (message, translated) => {
    expect(translateUi("zh-CN", message)).toBe(translated);
    expect(translateUi("en", message)).toBe(message);
  });

  it("interpolates translated UI messages without translating their values", () => {
    const values = { name: "Projects {count} <script>", count: 2 };
    expect(translateUi("zh-CN", "Toggle {name} details", values)).toBe(
      "展开或收起 Projects {count} <script> 详情",
    );
    expect(translateUi("en", "Toggle {name} details", values)).toBe(
      "Toggle Projects {count} <script> details",
    );
    expect(translateUi("zh-CN", "Unknown {name} {missing}", values)).toBe(
      "Unknown Projects {count} <script> {missing}",
    );
  });

  it("formats pull request counts and keeps branch names verbatim", () => {
    expect(translateUi("zh-CN", "{count} of {total} failing", { count: 1, total: 9 })).toBe(
      "9 项检查中 1 项失败",
    );
    expect(translateUi("en", "{count} of {total} failing", { count: 1, total: 9 })).toBe(
      "1 of 9 failing",
    );
    expect(translateUi("zh-CN", "Conflicts with {branch}", { branch: "Summary/{count}" })).toBe(
      "与 Summary/{count} 冲突",
    );
    expect(translateUi("zh-CN", "Comments ({count})", { count: 0 })).toBe("评论（0）");
  });
});
