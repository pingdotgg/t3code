import { describe, expect, it } from "vite-plus/test";
import { markdownWithTextDirection } from "./markdownDocument";
const RLM = "‏";

describe("markdownWithTextDirection", () => {
  it("marks Arabic list items that open with an English name", () => {
    const markdown = [
      "## للنمو والتقوية",
      "",
      "- **Plantur**، Haarserum 100 مل، 14,95 €. سيروم مخصص للشعر الطويل بالكافيين، أغلى واحد في القائمة.",
      "- **Bali Curls**، زيت إكليل الجبل للفروة والشعر، موجه للشعر اللي بيخف.",
    ].join("\n");

    expect(markdownWithTextDirection(markdown)).toBe(
      [
        "## للنمو والتقوية",
        "",
        `- **${RLM}Plantur**، Haarserum 100 مل، 14,95 €. سيروم مخصص للشعر الطويل بالكافيين، أغلى واحد في القائمة.`,
        `- **${RLM}Bali Curls**، زيت إكليل الجبل للفروة والشعر، موجه للشعر اللي بيخف.`,
      ].join("\n"),
    );
  });

  it("skips code and keeps task list checkboxes intact", () => {
    const markdown = "```\nconst a = 'مرحبا';\n```\n\n- [ ] npm تشغيل الأوامر من المجلد الرئيسي";
    expect(markdownWithTextDirection(markdown)).toBe(
      `\`\`\`\nconst a = 'مرحبا';\n\`\`\`\n\n- [ ] ${RLM}npm تشغيل الأوامر من المجلد الرئيسي`,
    );
  });

  it("leaves formulas out of the count when math renders", () => {
    const markdown = "السرعة تساوي $\\text{distance over time}$";
    expect(markdownWithTextDirection(markdown, true)).toBe(markdown);
  });
});
