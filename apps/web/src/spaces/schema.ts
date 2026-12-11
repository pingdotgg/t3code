import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { getSchema, Mark, Node, type Extensions } from "@tiptap/core";

import type { SpaceBlock, SpaceKnownMark } from "@t2code/contracts/spaces";
import { isKnownSpaceBlock, isSpaceTableBlock } from "@t2code/client-runtime/spaces";

const blockAttributes = () => ({ block: { default: null, rendered: false } });
const listTypes = new Set(["bulleted_item", "numbered_item", "todo_item", "toggle"]);
export const richBlockTypes = [
  "paragraph",
  "heading",
  "quote",
  "callout",
  "bulleted_item",
  "numbered_item",
  "todo_item",
  "toggle",
] as const;

export const spaceSchemaExtensions: Extensions = [
  Node.create({ name: "doc", topNode: true, content: "spaceBlock*" }),
  Node.create({ name: "text", group: "inline" }),
  Node.create({
    name: "spaceBody",
    content: "inline*",
    defining: true,
    renderHTML: () => ["div", { "data-space-body": "", style: "white-space: pre-wrap" }, 0],
  }),
  ...richBlockTypes.map((name) =>
    Node.create({
      name,
      group: "spaceBlock",
      defining: true,
      content: listTypes.has(name) ? "spaceBody spaceBlock*" : "inline*",
      addAttributes: blockAttributes,
      renderHTML({ node }) {
        const block = node.attrs.block as SpaceBlock;
        const known = isKnownSpaceBlock(block) ? block : null;
        const tag =
          name === "heading"
            ? `h${known?.type === "heading" ? known.content.level : 2}`
            : name === "quote"
              ? "blockquote"
              : "div";
        const attributes = {
          "data-space-block": block.id,
          "data-space-type": name,
          "data-space-checked":
            known?.type === "todo_item" ? String(known.content.checked) : undefined,
          "data-space-icon": known?.type === "callout" ? known.content.icon : undefined,
          style: "white-space: pre-wrap",
        };
        if (name === "todo_item")
          return [
            "div",
            attributes,
            [
              "input",
              {
                type: "checkbox",
                "data-space-todo": "",
                "aria-label": m(msg("Done")),
                contenteditable: "false",
                ...(known?.type === "todo_item" && known.content.checked ? { checked: "" } : {}),
              },
            ],
            ["div", { "data-space-list-content": "" }, 0],
          ];
        if (listTypes.has(name))
          return ["div", attributes, ["div", { "data-space-list-content": "" }, 0]];
        return [tag, attributes, 0];
      },
    }),
  ),
  Node.create({
    name: "code",
    group: "spaceBlock",
    content: "text*",
    marks: "",
    code: true,
    defining: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => [
      "pre",
      { "data-space-block": (node.attrs.block as SpaceBlock).id },
      ["code", {}, 0],
    ],
  }),
  Node.create({
    name: "tabs",
    group: "spaceBlock",
    content: "tabPane*",
    defining: true,
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => [
      "div",
      { "data-space-block": (node.attrs.block as SpaceBlock).id, "data-space-type": "tabs" },
      0,
    ],
  }),
  Node.create({
    name: "tabPane",
    content: "spaceBlock*",
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => [
      "div",
      { "data-space-pane": (node.attrs.block as SpaceBlock).id },
      0,
    ],
  }),
  Node.create({
    name: "syncedBlock",
    group: "spaceBlock",
    content: "spaceBlock*",
    defining: true,
    isolating: true,
    addAttributes: blockAttributes,
    parseHTML: () => [{ tag: "div[data-space-block][data-space-type=synced_block]" }],
    renderHTML: ({ node }) => [
      "div",
      {
        "data-space-block": (node.attrs.block as SpaceBlock).id,
        "data-space-type": "synced_block",
      },
      0,
    ],
  }),
  Node.create({
    name: "syncedRef",
    group: "spaceBlock",
    atom: true,
    selectable: true,
    isolating: true,
    addAttributes: blockAttributes,
    parseHTML: () => [{ tag: "div[data-space-block][data-space-type=synced_ref]" }],
    renderHTML: ({ node }) => [
      "div",
      {
        "data-space-block": (node.attrs.block as SpaceBlock).id,
        "data-space-type": "synced_ref",
        contenteditable: "false",
      },
    ],
  }),
  Node.create({
    name: "spaceMedia",
    group: "spaceBlock",
    content: "inline*",
    defining: true,
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => [
      "figure",
      { "data-space-block": (node.attrs.block as SpaceBlock).id },
      ["figcaption", {}, 0],
    ],
  }),
  Node.create({
    name: "spaceTable",
    group: "spaceBlock",
    content: "spaceTableRow+",
    defining: true,
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => {
      const block = node.attrs.block as SpaceBlock;
      return [
        "div",
        {
          "data-space-block": block.id,
          "data-space-type": "table",
          "data-header-row": String(isSpaceTableBlock(block) && block.content.headerRow),
        },
        ["table", {}, ["tbody", {}, 0]],
      ];
    },
  }),
  Node.create({ name: "spaceTableRow", content: "spaceTableCell+", renderHTML: () => ["tr", 0] }),
  Node.create({
    name: "spaceTableCell",
    content: "inline*",
    isolating: true,
    whitespace: "pre",
    renderHTML: () => ["td", { style: "white-space: pre-wrap" }, 0],
  }),
  Node.create({
    name: "spaceToc",
    group: "spaceBlock",
    atom: true,
    selectable: true,
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => [
      "div",
      {
        "data-space-block": (node.attrs.block as SpaceBlock).id,
        "data-space-type": "table_of_contents",
        contenteditable: "false",
      },
    ],
  }),
  Node.create({
    name: "spaceColumnList",
    group: "spaceBlock",
    content: "spaceColumn*",
    defining: true,
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => [
      "div",
      {
        "data-space-block": (node.attrs.block as SpaceBlock).id,
        "data-space-type": "column_list",
      },
      0,
    ],
  }),
  Node.create({
    name: "spaceColumn",
    content: "spaceBlock*",
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => [
      "div",
      { "data-space-column": (node.attrs.block as SpaceBlock).id },
      0,
    ],
  }),
  Node.create({
    name: "spaceBookmark",
    group: "spaceBlock",
    atom: true,
    selectable: true,
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML: ({ node }) => [
      "div",
      {
        "data-space-block": (node.attrs.block as SpaceBlock).id,
        "data-space-type": "bookmark",
        contenteditable: "false",
      },
    ],
  }),
  Node.create({
    name: "spaceAtom",
    group: "spaceBlock",
    atom: true,
    selectable: true,
    isolating: true,
    addAttributes: blockAttributes,
    renderHTML({ node }) {
      const block = node.attrs.block as SpaceBlock;
      if (isKnownSpaceBlock(block) && block.type === "divider")
        return ["hr", { "data-space-block": block.id, contenteditable: "false" }];
      return [
        "div",
        { "data-space-block": block.id, contenteditable: "false" },
        `${block.type} (read only)`,
      ];
    },
  }),
  ...(
    [
      "bold",
      "italic",
      "underline",
      "strike",
      "code",
      "color",
      "highlight",
      "link",
      "page_mention",
      "block_mention",
      "thread_mention",
    ] as const
  ).map((name) =>
    Mark.create({
      name: `space_${name}`,
      inclusive: name !== "link" && !name.endsWith("mention"),
      excludes: `space_${name}`,
      addAttributes: () => ({ value: { default: null, rendered: false } }),
      renderHTML({ mark }) {
        const value = mark.attrs.value as SpaceKnownMark;
        if (value.type === "link")
          return ["a", { href: value.href, rel: "noopener noreferrer" }, 0];
        if (value.type === "color") return ["span", { "data-space-color": value.value }, 0];
        if (value.type === "highlight") return ["span", { "data-space-highlight": value.value }, 0];
        const tag =
          { bold: "strong", italic: "em", underline: "u", strike: "s", code: "code" }[
            name as "bold" | "italic" | "underline" | "strike" | "code"
          ] ?? "span";
        return [tag, {}, 0];
      },
    }),
  ),
];

export const spaceSchema = getSchema(spaceSchemaExtensions);
