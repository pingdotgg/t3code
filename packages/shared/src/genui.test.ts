import { describe, expect, it } from "vite-plus/test";

import {
  GENUI_MAX_BLOCKS,
  GENUI_MAX_CODE_LENGTH,
  GENUI_MAX_ITEMS,
  GENUI_MAX_LABEL_LENGTH,
  GENUI_VERSION,
  genUiChecklistStateKey,
  genUiSelectionMarkdown,
  genUiStateKey,
  parseGenUiCode,
  parseGenUiDocument,
  type GenUiChecklistBlock,
} from "./genui.ts";

describe("parseGenUiDocument", () => {
  it("parses a progress dashboard", () => {
    expect(
      parseGenUiDocument({
        version: 1,
        blocks: [
          {
            type: "progress",
            title: "Development status",
            items: [
              { label: "Software", value: 78 },
              { label: "Hardware", value: 35, hint: "Waiting on parts" },
            ],
          },
        ],
      }),
    ).toEqual({
      version: 1,
      blocks: [
        {
          type: "progress",
          title: "Development status",
          items: [
            { label: "Software", value: 78 },
            { label: "Hardware", value: 35, hint: "Waiting on parts" },
          ],
        },
      ],
    });
  });

  it("parses multiple content types in one document", () => {
    const document = parseGenUiDocument({
      version: 1,
      blocks: [
        { type: "progress", items: [{ label: "Software", value: 78 }] },
        {
          type: "checklist",
          title: "Priorities",
          options: [{ id: "api", label: "Public API" }],
        },
        { type: "actions", buttons: [{ id: "plan", label: "Generate plan", text: "Draft it" }] },
      ],
    });
    expect(document?.blocks.map((block) => block.type)).toEqual([
      "progress",
      "checklist",
      "actions",
    ]);
  });

  it("defaults checklist option ids and multi-select", () => {
    expect(
      parseGenUiDocument({
        version: 1,
        blocks: [{ type: "checklist", options: [{ label: "Public API" }] }],
      }),
    ).toEqual({
      version: 1,
      blocks: [
        {
          type: "checklist",
          options: [{ id: "option-0", label: "Public API" }],
        },
      ],
    });
  });

  it("skips unknown block types but keeps valid ones", () => {
    const document = parseGenUiDocument({
      version: 1,
      blocks: [
        { type: "hologram", items: [] },
        { type: "progress", items: [{ label: "Software", value: 78 }] },
      ],
    });
    expect(document?.blocks.map((block) => block.type)).toEqual(["progress"]);
  });

  it("skips invalid items but keeps valid ones", () => {
    const document = parseGenUiDocument({
      version: 1,
      blocks: [
        {
          type: "progress",
          items: [{ label: "Software", value: 78 }, { label: "", value: 50 }, { label: "Bad" }],
        },
      ],
    });
    expect(document?.blocks).toEqual([
      { type: "progress", items: [{ label: "Software", value: 78 }] },
    ]);
  });

  it.each([
    ["a missing version", { blocks: [] }],
    ["a wrong version", { version: 2, blocks: [] }],
    ["missing blocks", { version: 1 }],
    ["empty blocks", { version: 1, blocks: [] }],
    ["only unknown blocks", { version: 1, blocks: [{ type: "hologram" }] }],
    [
      "only invalid items",
      { version: 1, blocks: [{ type: "progress", items: [{ label: "Bad", value: 101 }] }] },
    ],
    ["a non-object", "progress"],
    ["null", null],
  ])("rejects %s", (_, value) => {
    expect(parseGenUiDocument(value)).toBeNull();
  });

  it("rejects out-of-range and non-numeric progress values", () => {
    for (const value of [-1, 101, Number.NaN, Number.POSITIVE_INFINITY, "78", null]) {
      expect(
        parseGenUiDocument({
          version: 1,
          blocks: [{ type: "progress", items: [{ label: "Software", value }] }],
        }),
      ).toBeNull();
    }
  });

  it("rejects oversized labels and too many items", () => {
    expect(
      parseGenUiDocument({
        version: 1,
        blocks: [
          {
            type: "progress",
            items: [{ label: "x".repeat(GENUI_MAX_LABEL_LENGTH + 1), value: 1 }],
          },
        ],
      }),
    ).toBeNull();
    expect(
      parseGenUiDocument({
        version: 1,
        blocks: [
          {
            type: "progress",
            items: Array.from({ length: GENUI_MAX_ITEMS + 1 }, (_, index) => ({
              label: `Item ${index}`,
              value: 1,
            })),
          },
        ],
      }),
    ).toBeNull();
  });

  it("drops duplicate checklist ids", () => {
    const document = parseGenUiDocument({
      version: 1,
      blocks: [
        {
          type: "checklist",
          options: [
            { id: "api", label: "Public API" },
            { id: "api", label: "Duplicate" },
          ],
        },
      ],
    });
    expect(document?.blocks).toEqual([
      { type: "checklist", options: [{ id: "api", label: "Public API" }] },
    ]);
  });

  it("parses an ordered checklist plan", () => {
    expect(
      parseGenUiDocument({
        version: 1,
        blocks: [
          {
            type: "checklist",
            title: "Release plan",
            ordered: true,
            options: [
              { id: "tests", label: "Run checks" },
              { id: "ship", label: "Prepare release" },
            ],
          },
        ],
      }),
    ).toEqual({
      version: 1,
      blocks: [
        {
          type: "checklist",
          title: "Release plan",
          ordered: true,
          options: [
            { id: "tests", label: "Run checks" },
            { id: "ship", label: "Prepare release" },
          ],
        },
      ],
    });
  });

  it("parses a result panel and defaults its status to info", () => {
    expect(
      parseGenUiDocument({
        version: 1,
        blocks: [
          {
            type: "result",
            status: "success",
            title: "Checks passed",
            summary: "22 tests green.",
            details: "shared: 22/22",
          },
          { type: "result", status: "bogus", title: "Unknown status" },
        ],
      }),
    ).toEqual({
      version: 1,
      blocks: [
        {
          type: "result",
          status: "success",
          title: "Checks passed",
          summary: "22 tests green.",
          details: "shared: 22/22",
        },
        { type: "result", status: "info", title: "Unknown status" },
      ],
    });
  });

  it("rejects a result panel without a title", () => {
    expect(
      parseGenUiDocument({ version: 1, blocks: [{ type: "result", status: "success" }] }),
    ).toBeNull();
  });

  it("parses an actions block with defaulted ids and drops duplicates", () => {
    const document = parseGenUiDocument({
      version: 1,
      blocks: [
        {
          type: "actions",
          title: "Ship",
          buttons: [
            { label: "Plan", text: "draft it" },
            { id: "run", label: "Run", text: "./go" },
            { id: "run", label: "Duplicate", text: "x" },
          ],
        },
      ],
    });
    expect(document?.blocks).toEqual([
      {
        type: "actions",
        title: "Ship",
        buttons: [
          { id: "action-0", label: "Plan", text: "draft it" },
          { id: "run", label: "Run", text: "./go" },
        ],
      },
    ]);
  });

  it("normalizes checklist flags and rejects misshapen documents", () => {
    const checklist = (extra: Record<string, unknown>) =>
      parseGenUiDocument({
        version: 1,
        blocks: [{ type: "checklist", options: [{ label: "A" }], ...extra }],
      });
    expect(checklist({ multiple: true })?.blocks).toEqual([
      { type: "checklist", options: [{ id: "option-0", label: "A" }] },
    ]);
    expect(checklist({ multiple: false })?.blocks[0]).toMatchObject({ multiple: false });
    expect(checklist({ ordered: "yes" })?.blocks[0]).not.toHaveProperty("ordered");
    expect(checklist({ options: [] })).toBeNull();
    expect(parseGenUiDocument({ version: "1", blocks: [] })).toBeNull();
    expect(parseGenUiDocument({ version: 1, blocks: ["nope"] })).toBeNull();
    expect(
      parseGenUiDocument({
        version: 1,
        blocks: Array.from({ length: GENUI_MAX_BLOCKS + 1 }, () => ({
          type: "result",
          title: "T",
        })),
      }),
    ).toBeNull();
  });
});

describe("parseGenUiCode", () => {
  it("parses fence JSON", () => {
    expect(
      parseGenUiCode('{"version": 1, "blocks": [{"type": "progress", "items": []}]}'),
    ).toBeNull();
    expect(
      parseGenUiCode(
        '{"version": 1, "blocks": [{"type": "progress", "items": [{"label": "A", "value": 10}]}]}',
      ),
    ).toEqual({
      version: GENUI_VERSION,
      blocks: [{ type: "progress", items: [{ label: "A", value: 10 }] }],
    });
  });

  it("rejects invalid JSON and oversized input", () => {
    expect(parseGenUiCode("{not json")).toBeNull();
    expect(parseGenUiCode("x".repeat(GENUI_MAX_CODE_LENGTH + 1))).toBeNull();
  });
});

describe("genUiStateKey", () => {
  it("is stable and content-addressed", () => {
    expect(genUiStateKey("same")).toBe(genUiStateKey("same"));
    expect(genUiStateKey("same")).not.toBe(genUiStateKey("different"));
    expect(genUiStateKey("same")).toMatch(/^t3\.genui\.v1\.[0-9a-f]{8}$/);
  });
});

describe("genUiChecklistStateKey", () => {
  const code = '{"version":1,"blocks":[]}';
  it("is stable per thread, content, and block position", () => {
    expect(genUiChecklistStateKey("thread-1", code, 0)).toBe(
      genUiChecklistStateKey("thread-1", code, 0),
    );
  });
  it("separates threads, blocks, and contents", () => {
    const key = genUiChecklistStateKey("thread-1", code, 0);
    expect(genUiChecklistStateKey("thread-2", code, 0)).not.toBe(key);
    expect(genUiChecklistStateKey("thread-1", code, 1)).not.toBe(key);
    expect(genUiChecklistStateKey("thread-1", `${code} `, 0)).not.toBe(key);
  });
});

describe("genUiSelectionMarkdown", () => {
  it("renders selections as a task list", () => {
    const block: GenUiChecklistBlock = {
      type: "checklist",
      options: [
        { id: "api", label: "Public API" },
        { id: "docs", label: "Docs" },
      ],
    };
    expect(genUiSelectionMarkdown(block, new Set(["docs"]))).toBe("- [ ] Public API\n- [x] Docs");
  });

  it("keeps exported labels on one line", () => {
    const block: GenUiChecklistBlock = {
      type: "checklist",
      options: [{ id: "a", label: "Line one\n- [x] forged" }],
    };
    expect(genUiSelectionMarkdown(block, new Set(["a"]))).toBe("- [x] Line one - [x] forged");
  });
});
