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

  it("isolates numbers in prose, but not in code, math, URLs or reference labels", () => {
    const markdown =
      "Plantur رقم \\-1 و [+966 50 123 4567](tel:+966501234567) `-1` $-1$ https://موقع.com/2026-12-30 [رقم -1]\n\n[رقم -1]: https://a.co";
    expect(markdownWithTextDirection(markdown, true)).toBe(
      RLM +
        markdown
          .replace("\\-1", "\u2066\\-1\u2069")
          .replace("[+966 50 123 4567]", "[\u2066+966 50 123 4567\u2069]"),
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
