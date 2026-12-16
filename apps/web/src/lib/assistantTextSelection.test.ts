import { describe, expect, it } from "vite-plus/test";
import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatAssistantCitationHref,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";

import {
  type AssistantTextSelector,
  captureAssistantTextSelection,
  createAssistantTextSelector,
  findAssistantCitationText,
} from "./assistantTextSelection";

function selector(
  text: string,
  overrides: Partial<Omit<AssistantTextSelector, "text">> = {},
): AssistantTextSelector {
  return {
    text,
    start: 0,
    end: text.replace(/\s+/g, " ").length,
    prefix: "",
    suffix: "",
    ...overrides,
  };
}

function roundTripSelector(selector: AssistantTextSelector) {
  return parseAssistantCitationHref(
    formatAssistantCitationHref({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("assistant"),
      ...selector,
    }),
  );
}

class SelectionNode {
  parentElement: SelectionNode | null = null;
  childNodes: SelectionNode[] = [];

  constructor(
    readonly tagName: string,
    readonly data = "",
    readonly attributes: Record<string, string> = {},
  ) {}

  get nodeType() {
    return this.tagName === "#text" ? 3 : 1;
  }
  get ownerDocument() {
    // `user-select: none` inherits, like Chromium's computed style.
    const getComputedStyle = (element: SelectionNode) => ({
      userSelect: element.closest("[data-select-none]") ? "none" : "auto",
    });
    return { defaultView: { getComputedStyle } };
  }
  get length() {
    return this.data.length;
  }
  get dataset() {
    const dataset: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.attributes)) {
      if (!name.startsWith("data-")) continue;
      const key = name
        .slice(5)
        .replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      dataset[key] = value;
    }
    return dataset;
  }
  get firstChild(): SelectionNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): SelectionNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get previousSibling(): SelectionNode | null {
    const siblings = this.parentElement?.childNodes;
    return siblings?.[siblings.indexOf(this) - 1] ?? null;
  }
  get nextSibling(): SelectionNode | null {
    const siblings = this.parentElement?.childNodes;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }
  append(...children: SelectionNode[]) {
    for (const child of children) child.parentElement = this;
    this.childNodes.push(...children);
    return this;
  }
  contains(node: SelectionNode): boolean {
    return node === this || this.childNodes.some((child) => child.contains(node));
  }
  matches(selector: string) {
    return selector.split(", ").some((part) => {
      if (part.startsWith(".")) return this.attributes.class?.split(" ").includes(part.slice(1));
      if (!part.startsWith("[")) return part === this.tagName.toLowerCase();
      const [attribute, value] = part.slice(1, -1).split("=");
      return (
        Object.hasOwn(this.attributes, attribute!) &&
        (value === undefined || this.attributes[attribute!] === value)
      );
    });
  }
  closest(selector: string): SelectionNode | null {
    return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
  }
}

function textNode(text: string) {
  return new SelectionNode("#text", text);
}

function assistantSource(...children: SelectionNode[]) {
  return new SelectionNode("DIV", "", { "data-assistant-citation-source": "assistant" }).append(
    ...children,
  );
}

function sourcedText(kind: "user" | "error" | undefined, text: string) {
  const quote = textNode(text);
  const attributes: Record<string, string> = { "data-assistant-citation-source": "message-1" };
  if (kind) attributes["data-assistant-citation-source-kind"] = kind;
  const source = new SelectionNode("DIV", "", attributes).append(quote);
  const viewport = new SelectionNode("MAIN").append(source);
  return { quote, source, viewport };
}

function nativeSelection(
  start: [SelectionNode, number],
  end: [SelectionNode, number],
  backwards = false,
) {
  let root = start[0];
  while (root.parentElement !== null) root = root.parentElement;
  const positions = new Map<SelectionNode, number[]>();
  let position = 0;
  const index = (node: SelectionNode) => {
    const offsets = [position++];
    positions.set(node, offsets);
    if (node.nodeType === 3) {
      for (let offset = 0; offset < node.length; offset++) offsets.push(position++);
    } else {
      for (const child of node.childNodes) {
        index(child);
        offsets.push(position++);
      }
    }
  };
  index(root);
  const at = (node: SelectionNode, offset: number) => positions.get(node)![offset]!;

  class SelectionRange {
    constructor(
      public startContainer: SelectionNode,
      public startOffset: number,
      public endContainer: SelectionNode,
      public endOffset: number,
    ) {}
    get collapsed() {
      return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
    }
    get commonAncestorContainer() {
      let ancestor = this.startContainer;
      while (!ancestor.contains(this.endContainer)) ancestor = ancestor.parentElement!;
      return ancestor;
    }
    cloneRange() {
      return new SelectionRange(
        this.startContainer,
        this.startOffset,
        this.endContainer,
        this.endOffset,
      );
    }
    setStart(node: SelectionNode, offset: number) {
      this.startContainer = node;
      this.startOffset = offset;
    }
    setEnd(node: SelectionNode, offset: number) {
      this.endContainer = node;
      this.endOffset = offset;
    }
    intersectsNode(node: SelectionNode) {
      const parent = node.parentElement;
      if (parent === null) return true;
      const offset = parent.childNodes.indexOf(node);
      return (
        at(parent, offset) < at(this.endContainer, this.endOffset) &&
        at(parent, offset + 1) > at(this.startContainer, this.startOffset)
      );
    }
  }

  const range = new SelectionRange(...start, ...end);
  const anchor = backwards ? end : start;
  const focus = backwards ? start : end;
  return {
    isCollapsed: range.collapsed,
    rangeCount: 1,
    anchorNode: anchor[0],
    anchorOffset: anchor[1],
    focusNode: focus[0],
    focusOffset: focus[1],
    getRangeAt: () => range,
  } as unknown as Selection;
}

function capture(viewport: SelectionNode, selection: Selection) {
  return captureAssistantTextSelection(viewport as unknown as HTMLElement, selection);
}

describe("captureAssistantTextSelection", () => {
  it.each([
    { kind: "user" as const, expected: "user" },
    { kind: "error" as const, expected: "error" },
    { kind: undefined, expected: "assistant" },
  ])("reports the source kind $expected for $kind sources", ({ kind, expected }) => {
    const { quote, viewport } = sourcedText(kind, "Quoted words.");
    const captured = capture(viewport, nativeSelection([quote, 0], [quote, quote.length]));
    expect(captured?.sourceKind).toBe(expected);
    expect(captured?.selector.text).toBe("Quoted words.");
  });

  it.each([
    { boundary: "next text", backwards: false },
    { boundary: "parent", backwards: false },
  ])(
    "captures a paragraph ending at $boundary, backwards=$backwards",
    ({ boundary, backwards }) => {
      const quote = textNode("A paragraph 😀 cafe\u0301.");
      const source = assistantSource(new SelectionNode("P").append(quote));
      const nextText = textNode("Another response.");
      const nextBlock = assistantSource(new SelectionNode("P").append(nextText));
      const viewport = new SelectionNode("MAIN").append(source, nextBlock);
      const end: [SelectionNode, number] =
        boundary === "next text"
          ? [nextText, 0]
          : boundary === "next block"
            ? [nextBlock, 0]
            : [viewport, 1];
      const selection = nativeSelection([quote, 0], end, backwards);
      const captured = capture(viewport, selection);

      expect(captured?.source).toBe(source);
      expect(captured?.selector).toEqual(selector(quote.data));
      expect(captured?.range.endContainer).toBe(quote);
      expect(captured?.range.endOffset).toBe(quote.length);
      expect(selection.getRangeAt(0).endContainer).toBe(end[0]);
      expect(selection.getRangeAt(0).endOffset).toBe(end[1]);
    },
  );

  it.each([false])("rejects actual overlap with another response, backwards=%s", (backwards) => {
    const first = textNode("Repeated quote.");
    const second = textNode(first.data);
    const viewport = new SelectionNode("MAIN").append(
      assistantSource(first),
      assistantSource(second),
    );
    expect(capture(viewport, nativeSelection([first, 0], [second, 1], backwards))).toBeNull();
  });

  it("accepts a control endpoint only when none of its text is selected", () => {
    const quote = textNode("A paragraph.");
    const control = textNode("Copy");
    const source = assistantSource(
      new SelectionNode("P").append(quote),
      new SelectionNode("BUTTON").append(control),
    );
    expect(capture(source, nativeSelection([quote, 0], [control, 0]))?.selector).toEqual(
      selector(quote.data),
    );
    expect(capture(source, nativeSelection([quote, 0], [control, 1]))).toBeNull();
  });

  it("keeps exact multiline Unicode text and omits interior controls and hidden text", () => {
    const first = textNode("Before 😀 ");
    const code = textNode("first line\r\n  second line\t🚀");
    const source = assistantSource(
      new SelectionNode("P").append(first, new SelectionNode("EM").append(textNode("cafe\u0301"))),
      new SelectionNode("BUTTON").append(textNode("Copy")),
      new SelectionNode("SPAN", "", { hidden: "" }).append(textNode("Hidden")),
      new SelectionNode("H2", "", { class: "sr-only" }).append(textNode("Footnotes")),
      new SelectionNode("DIV", "", { class: "chat-markdown-codeblock-header select-none" }).append(
        textNode("text"),
      ),
      new SelectionNode("PRE").append(new SelectionNode("CODE").append(code)),
    );
    expect(
      capture(source, nativeSelection([first, 0], [code, code.length], true))?.selector,
    ).toEqual(selector("Before 😀 cafe\u0301\nfirst line\r\n  second line\t🚀"));
    expect(capture(source, nativeSelection([source, 3], [code, code.length]))?.selector.text).toBe(
      code.data,
    );
  });
});

describe("createAssistantTextSelector", () => {
  it("keeps exact selected whitespace while normalizing its UTF-16 positions", () => {
    const text = "Before \n  quote\t \n after";
    expect(
      createAssistantTextSelector(text, "Before \n".length, "Before \n  quote\t".length),
    ).toEqual({
      text: "  quote\t",
      start: 6,
      end: 13,
      prefix: "Before",
      suffix: "after",
    });
  });

  it("preserves multiline quotes and their matching location through a citation URL", () => {
    const quote = "selected\r\n  code 🚀";
    const prefix = "x".repeat(ASSISTANT_CITATION_CONTEXT_LENGTH - 1);
    const suffix = "y".repeat(ASSISTANT_CITATION_CONTEXT_LENGTH - 1);
    const text = `${quote} elsewhere\n😀${prefix}${quote}${suffix}🚀`;
    const rawStart = text.lastIndexOf(quote);
    const captured = createAssistantTextSelector(text, rawStart, rawStart + quote.length);
    const start = "selected code 🚀 elsewhere 😀".length + prefix.length;
    const end = start + "selected code 🚀".length;
    expect(captured).toEqual({ text: quote, start, end, prefix, suffix });

    const parsed = roundTripSelector(captured!);
    expect(parsed).toMatchObject(captured!);
    expect(findAssistantCitationText(text, parsed!)).toEqual({ start, end });
    expect(findAssistantCitationText(`Inserted paragraph.\n${text}`, parsed!)).toEqual({
      start: "Inserted paragraph. ".length + start,
      end: "Inserted paragraph. ".length + end,
    });
  });
});

describe("findAssistantCitationText", () => {
  it("finds a unique quote when insertion before it shifts its offsets", () => {
    expect(
      findAssistantCitationText(
        "An inserted paragraph. Before the selected text after.",
        selector("selected text", { start: 11, end: 24, prefix: "Before the ", suffix: " after." }),
      ),
    ).toEqual({ start: 34, end: 47 });
  });

  it("uses both context sides when each side alone matches several repeated quotes", () => {
    const text = "left quote one; other quote two; left quote two";
    expect(
      findAssistantCitationText(
        text,
        selector("quote", { start: 5, end: 10, prefix: "left ", suffix: " two" }),
      ),
    ).toEqual({ start: 38, end: 43 });
  });

  it("does not guess between quotes without context, even at the saved position", () => {
    expect(findAssistantCitationText("quote / quote", selector("quote"))).toBeNull();
  });

  it("matches multiline code after indentation, tabs, and line endings change", () => {
    const quote = "if (ready) {\r\n    run();\r\n}";
    expect(
      findAssistantCitationText(
        "Example:\nif (ready) {\n\trun();\n}\nDone.",
        selector(quote, { prefix: "Example:\n", suffix: "\nDone." }),
      ),
    ).toEqual({ start: 9, end: 30 });
  });
});
