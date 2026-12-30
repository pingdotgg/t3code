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

  it("gives each line of a sent message its own direction", () => {
    const markdown = "مرحبا بك\nHello there\n\nReact مكتبة جميلة";
    expect(markdownWithTextDirection(markdown, false, true)).toBe(
      `\u200f\u200e\u200fمرحبا بك\n\u200e\u200f\u200eHello there\n\n${RLM}React مكتبة جميلة`,
    );
  });

  it("skips code and keeps task list checkboxes intact", () => {
    const markdown = "```\nconst a = 'مرحبا';\n```\n\n- [ ] npm تشغيل الأوامر من المجلد الرئيسي";
    expect(markdownWithTextDirection(markdown)).toBe(
      `\`\`\`\nconst a = 'مرحبا';\n\`\`\`\n\n- [ ] ${RLM}npm تشغيل الأوامر من المجلد الرئيسي`,
    );
  });

  it("keeps inline math out of the count only when math renders", () => {
    const list = "- المتغيرات: $a$، $b$، $c$\n- القيم: $x$، $y$، $z$";
    expect(markdownWithTextDirection("المتغيرات $a$، $b$، $c$", true)).toBe(
      "المتغيرات $a$، $b$، $c$",
    );
    expect(markdownWithTextDirection(list, true)).toBe(list);
    const quote = "> الصيغة:\n>\n> $$\\text{total cost} = \\text{base price}$$";
    expect(markdownWithTextDirection(quote, true)).toBe(quote.replace("ال", "\u200eال"));
    expect(markdownWithTextDirection("المتغيرات $a$، $b$، $c$")).toBe("‎المتغيرات $a$، $b$، $c$");
  });
});
