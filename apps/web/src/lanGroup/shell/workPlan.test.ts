import type { LanGroupMember, LanGroupMemberId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { insertMention, mentionCandidates, type PickedMention } from "./mentions";
import { proposeWorkPlan, workPlanSteps } from "./workPlan";

const member = (id: string, name: string, ai: boolean): LanGroupMember => ({
  id: id as LanGroupMemberId,
  name,
  role: "member",
  client: "desktop",
  online: true,
  joinedAt: "2026-12-04T00:00:00.000Z",
  ai: ai ? { status: "idle" } : null,
});
const candidates = mentionCandidates([member("zhang", "张三", false), member("li", "李四", true)]);
const byLabel = (label: string) => candidates.find((candidate) => candidate.label === label)!;

/** Builds a message from text and picked mentions, as the composer does. */
function compose(...parts: ReadonlyArray<string | { readonly at: string }>) {
  let text = "";
  const picked: Array<PickedMention> = [];
  for (const part of parts) {
    if (typeof part === "string") {
      text += part;
      continue;
    }
    const inserted = insertMention(
      `${text}@`,
      { start: text.length, end: text.length + 1 },
      byLabel(part.at),
    );
    text = inserted.text;
    picked.push(inserted.picked);
  }
  return { text, picked };
}

describe("proposeWorkPlan", () => {
  it("splits a message at each @ when it says one comes after another", () => {
    const { text, picked } = compose(
      { at: "李四's AI" },
      "改导出代码，加上中文表头。做完后",
      { at: "张三" },
      "验收一下",
    );
    expect(proposeWorkPlan(text, picked)).toEqual([
      {
        mention: { type: "member-ai", memberId: "li" },
        label: "李四's AI",
        title: "改导出代码，加上中文表头",
        details: "改导出代码，加上中文表头",
      },
      {
        mention: { type: "member", memberId: "zhang" },
        label: "张三",
        title: "验收一下",
        details: "验收一下",
      },
    ]);
  });

  it("knows English connectors as whole words", () => {
    const then = compose(
      { at: "Group AI" },
      "write the export, then ",
      { at: "李四" },
      "review it",
    );
    expect(proposeWorkPlan(then.text, then.picked)?.map((step) => step.title)).toEqual([
      "write the export",
      "review it",
    ]);
    const word = compose({ at: "Group AI" }, "fix authentication ", { at: "李四" }, "thanks");
    expect(proposeWorkPlan(word.text, word.picked)).toBeNull();
  });

  it("leaves a single @, or one target named twice, as a plain message", () => {
    const one = compose({ at: "李四's AI" }, "改代码，然后发 PR");
    expect(proposeWorkPlan(one.text, one.picked)).toBeNull();
    const twice = compose({ at: "李四" }, "看看，然后", { at: "李四" }, "再看看");
    expect(proposeWorkPlan(twice.text, twice.picked)).toBeNull();
  });

  it("needs a title for every step before it is sent", () => {
    const { text, picked } = compose({ at: "李四's AI" }, "然后", { at: "张三" }, "验收");
    const steps = proposeWorkPlan(text, picked)!;
    expect(steps[0]?.title).toBe("");
    expect(workPlanSteps(steps)).toBeNull();
    expect(
      workPlanSteps(steps.map((step) => ({ ...step, title: `${step.title} 写测试 ` }))),
    ).toEqual([
      { assignee: { type: "member-ai", memberId: "li" }, title: "写测试", details: "" },
      { assignee: { type: "member", memberId: "zhang" }, title: "验收 写测试", details: "验收" },
    ]);
  });
});
