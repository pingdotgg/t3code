import type { MoorageNoteNode } from "@t3tools/contracts";

const MARKS: Readonly<Record<string, string>> = { bold: "**", italic: "*", strike: "~~" };
const text = (value: unknown) => (typeof value === "string" ? value : "");

function inline({ type, text: words = "", marks = [] }: MoorageNoteNode): string {
  if (type === "hardBreak") return "  \n";
  if (marks.some((mark) => mark.type === "code")) return `\`${words}\``;
  // A mark next to a space is no mark in Markdown.
  const [, before = "", inner = "", after = ""] = /^(\s*)(.*?)(\s*)$/s.exec(words) ?? [];
  if (inner === "") return words;
  const escaped = inner.replace(/[\\`*_[\]<]/g, "\\$&");
  const marked = marks.reduce((value, mark) => {
    if (mark.type === "link") return `[${value}](${text(mark.attrs?.href)})`;
    const sign = MARKS[mark.type] ?? "";
    return `${sign}${value}${sign}`;
  }, escaped);
  return before + marked + after;
}

const indented = (block: string, by: string) => block.replace(/\n(?=.)/g, `\n${by}`);

export interface NotePicture {
  readonly key: string;
  /** The name it has beside the Markdown, unlike that of any other picture of the note. */
  readonly name: string;
}

/** A note as one Markdown text, with the pictures it shows by name. */
export function noteMarkdown(note: MoorageNoteNode) {
  const pictures: Array<NotePicture> = [];
  const item = (node: MoorageNoteNode, sign: string) =>
    `${sign}${indented(blocks(node.content, "\n"), " ".repeat(sign.length))}`;

  function block(node: MoorageNoteNode): string {
    const { content = [], attrs } = node;
    switch (node.type) {
      case "heading":
        return `${"#".repeat(Number(attrs?.level) || 1)} ${content.map(inline).join("")}`;
      case "bulletList":
        return content.map((entry) => item(entry, "- ")).join("\n");
      case "orderedList":
        return content
          .map((entry, index) => item(entry, `${(Number(attrs?.start) || 1) + index}. `))
          .join("\n");
      case "taskList":
        return content
          .map((entry) => item(entry, entry.attrs?.checked === true ? "- [x] " : "- [ ] "))
          .join("\n");
      case "blockquote":
        return `> ${blocks(content).replace(/\n/g, "\n> ")}`;
      case "codeBlock":
        return `\`\`\`${text(attrs?.language)}\n${content.map((entry) => entry.text ?? "").join("")}\n\`\`\``;
      case "horizontalRule":
        return "---";
      case "picture": {
        const key = text(attrs?.key);
        const file = text(attrs?.file) || "picture.png";
        const taken = pictures.some((picture) => picture.name === file);
        const name = taken ? `${pictures.length + 1}-${file}` : file;
        if (key) pictures.push({ key, name });
        return `![${text(attrs?.alt)}](<${name}>)`;
      }
      default:
        return content.map(inline).join("");
    }
  }
  const blocks = (nodes: ReadonlyArray<MoorageNoteNode> = [], between = "\n\n") =>
    nodes.map(block).join(between);

  return { markdown: blocks(note.content), pictures };
}
