import { describe, expect, it } from "vite-plus/test";
import { markdownWithTextDirection } from "./markdownDocument";

const LRM = "‎";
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

  it("keeps an English list on one side when one item opens in Arabic", () => {
    const markdown = "- Install the package first.\n- مرحبا then run the build and tests.";
    expect(markdownWithTextDirection(markdown)).toBe(
      `- Install the package first.\n- ${LRM}مرحبا then run the build and tests.`,
    );
  });

  it("marks a byte order mark paragraph whose Hebrew is written as character references", () => {
    expect(markdownWithTextDirection("\uFEFFAPI &#x5D0; &#x5D1;")).toBe(
      `\uFEFF${RLM}API &#x5D0; &#x5D1;`,
    );
  });

  it("skips code and keeps task list checkboxes intact", () => {
    const markdown = "```\nconst a = 'مرحبا';\n```\n\n- [ ] npm تشغيل الأوامر من المجلد الرئيسي";
    expect(markdownWithTextDirection(markdown)).toBe(
      `\`\`\`\nconst a = 'مرحبا';\n\`\`\`\n\n- [ ] ${RLM}npm تشغيل الأوامر من المجلد الرئيسي`,
    );
  });

  it("keeps words apart across table cells", () => {
    const markdown = "| Name | الاسم | الوصف |\n| --- | --- | --- |\n| Price | السعر | القيمة |";
    expect(markdownWithTextDirection(markdown)).toBe(
      `| ${RLM}Name | الاسم | الوصف |\n| --- | --- | --- |\n| ${RLM}Price | السعر | القيمة |`,
    );
  });

  it("puts the mark before a link so references and autolinks still parse", () => {
    const markdown = [
      "[Plantur] هذا شرح عربي طويل للمنتج",
      "",
      "<https://example.com> هذا شرح عربي طويل للرابط",
      "",
      "[Plantur]: /product",
    ].join("\n");
    expect(markdownWithTextDirection(markdown)).toBe(
      [
        `${RLM}[Plantur] هذا شرح عربي طويل للمنتج`,
        "",
        `${RLM}<https://example.com> هذا شرح عربي طويل للرابط`,
        "",
        "[Plantur]: /product",
      ].join("\n"),
    );
  });

  it("marks Arabic paragraphs that open with inline code", () => {
    expect(markdownWithTextDirection("`npm` تشغيل الأوامر من المجلد الرئيسي")).toBe(
      `${RLM}\`npm\` تشغيل الأوامر من المجلد الرئيسي`,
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
