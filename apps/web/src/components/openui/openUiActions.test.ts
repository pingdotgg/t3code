import { describe, expect, it } from "vite-plus/test";

import { formatOpenUiDraft, OPENUI_MAX_DRAFT_LENGTH, reduceOpenUiAction } from "./openUiActions";
import { asText, stripInvisible } from "./openUiProps";

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => String.fromCodePoint(from + index));

const INVISIBLE = [
  ...range(0xe0000, 0xe007f),
  ...range(0x202a, 0x202e),
  ...range(0x2066, 0x2069),
  ...range(0x200b, 0x200f),
  "\u2060",
  "\ufeff",
  "\u0000",
  "\u0007",
  "\r",
];

describe("reduceOpenUiAction", () => {
  it("drafts the label when there is no action", () => {
    expect(reduceOpenUiAction(undefined, "Retry")).toEqual({
      type: "draft",
      draft: { message: "Retry" },
    });
    expect(reduceOpenUiAction(null, "Retry")).toEqual({
      type: "draft",
      draft: { message: "Retry" },
    });
  });

  it("reads @ToAssistant and its context from an evaluated plan", () => {
    const plan = {
      steps: [{ type: "continue_conversation", message: "Approve it", context: { id: 7 } }],
    };
    expect(reduceOpenUiAction(plan, "Approve")).toEqual({
      type: "draft",
      draft: { message: "Approve it", context: { id: 7 } },
    });
  });

  it("falls back to the label when @ToAssistant has no message", () => {
    expect(reduceOpenUiAction({ steps: [{ type: "continue_conversation" }] }, "Approve")).toEqual({
      type: "draft",
      draft: { message: "Approve", context: undefined },
    });
  });

  it("reads the legacy shape too", () => {
    expect(
      reduceOpenUiAction({ type: "continue_conversation", params: { context: "c" } }, "Go"),
    ).toEqual({ type: "draft", draft: { message: "Go", context: "c" } });
    expect(
      reduceOpenUiAction({ type: "open_url", params: { url: "https://example.com" } }, "Go"),
    ).toEqual({ type: "open_url", url: "https://example.com/" });
  });

  it("opens only links the URL check allows", () => {
    expect(
      reduceOpenUiAction({ steps: [{ type: "open_url", url: "https://example.com/a" }] }, "x"),
    ).toEqual({ type: "open_url", url: "https://example.com/a" });
    expect(
      reduceOpenUiAction({ steps: [{ type: "open_url", url: "javascript:alert(1)" }] }, "x"),
    ).toEqual({ type: "inert", reason: "blocked-link" });
  });

  it("never forwards @Run, @Set, @Reset or library actions", () => {
    for (const step of [
      { type: "run", statementId: "save", refType: "mutation" },
      { type: "set", target: "$x", valueAST: {} },
      { type: "reset", targets: ["$x"] },
      { type: "custom_action", name: "CopyToClipboard", params: { text: "t" } },
      { type: "anything_else" },
    ]) {
      expect(reduceOpenUiAction({ steps: [step] }, "x")).toEqual({
        type: "inert",
        reason: "unsupported",
      });
      expect(reduceOpenUiAction(step, "x")).toEqual({ type: "inert", reason: "unsupported" });
    }
  });

  it("takes only the first allowed step of a plan", () => {
    const plan = {
      steps: [
        { type: "run", statementId: "save", refType: "mutation" },
        { type: "continue_conversation", message: "first" },
        { type: "open_url", url: "https://example.com" },
        { type: "continue_conversation", message: "second" },
      ],
    };
    expect(reduceOpenUiAction(plan, "x")).toEqual({
      type: "draft",
      draft: { message: "first", context: undefined },
    });
  });

  it("ignores actions that are not objects", () => {
    for (const action of ["@Run(x)", 42, true, ["a"]]) {
      expect(reduceOpenUiAction(action, "x")).toEqual({ type: "inert", reason: "unsupported" });
    }
  });
});

describe("formatOpenUiDraft", () => {
  it("is the message alone for a plain button", () => {
    expect(formatOpenUiDraft({ message: "  Retry the deploy  " })).toBe("Retry the deploy");
  });

  it("lists form answers a person can read", () => {
    expect(
      formatOpenUiDraft({
        message: "Submit",
        formName: "deploy",
        fields: [
          { label: "Env", value: "staging" },
          { label: "Notify", value: true },
          { label: "Dry run", value: false },
          { label: "Notes", value: "line one\nline two" },
          { label: "Owner", value: "   " },
        ],
      }),
    ).toBe(
      [
        "Submit",
        "",
        "Form: deploy",
        "- Env: staging",
        "- Notify: yes",
        "- Dry run: no",
        "- Notes: line one",
        "  line two",
        "- Owner: (empty)",
      ].join("\n"),
    );
  });

  it("shows @ToAssistant context as a visible JSON block", () => {
    expect(formatOpenUiDraft({ message: "Approve", context: { orderId: 42 } })).toBe(
      ["Approve", "", "Context:", "```json", '{\n  "orderId": 42\n}', "```"].join("\n"),
    );
  });

  it("fences context longer than any backtick run inside it", () => {
    const text = formatOpenUiDraft({ message: "m", context: "a ```` b" });
    expect(text).toContain("`````json");
    expect(text.endsWith("`````")).toBe(true);
  });

  it("survives context that cannot be serialized", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(formatOpenUiDraft({ message: "m", context: cyclic })).toBe("m");
    expect(formatOpenUiDraft({ message: "m", context: 10n })).toBe("m");
  });

  it("caps each answer, the context and the whole draft", () => {
    const long = "x".repeat(5_000);
    const field = formatOpenUiDraft({ message: "m", fields: [{ label: "L", value: long }] });
    expect(field.length).toBeLessThan(1_100);
    expect(field.endsWith("…")).toBe(true);

    const context = formatOpenUiDraft({ message: "m", context: long });
    expect(context.length).toBeLessThan(1_100);

    const fields = Array.from({ length: 50 }, (_, index) => ({
      label: `Field ${index}`,
      value: "v".repeat(500),
    }));
    const whole = formatOpenUiDraft({ message: "m", fields });
    expect(whole.length).toBe(OPENUI_MAX_DRAFT_LENGTH);
    expect(whole.endsWith("…")).toBe(true);
  });
});

describe("invisible characters", () => {
  it.each(INVISIBLE.map((char) => [`U+${char.codePointAt(0)!.toString(16).toUpperCase()}`, char]))(
    "removes %s from every part of a draft",
    (_name, char) => {
      const text = formatOpenUiDraft({
        message: `Ap${char}prove`,
        formName: `de${char}ploy`,
        fields: [{ label: `La${char}bel`, value: `va${char}lue` }],
        context: { [`ke${char}y`]: `ba${char}r` },
      });
      expect(text).toContain("Approve");
      expect(text).toContain("Form: deploy");
      expect(text).toContain("- Label: value");
      // JSON writes a control character as a visible unicode escape; the rest would pass through raw.
      if (char.codePointAt(0)! >= 0x20) expect(text).toContain('"key": "bar"');
      expect(text).not.toContain(char);
    },
  );

  it("keeps line breaks and tabs", () => {
    expect(stripInvisible("a\nb\tc")).toBe("a\nb\tc");
    expect(formatOpenUiDraft({ message: "m", fields: [{ label: "L", value: "a\nb\tc" }] })).toBe(
      "m\n\nForm\n- L: a\n  b\tc",
    );
  });

  it("removes them from the text a card draws, such as a button label", () => {
    expect(asText("Appr\u202Eove\u{E0041}")).toBe("Approve");
    expect(asText("\u200B")).toBe("");
  });
});
