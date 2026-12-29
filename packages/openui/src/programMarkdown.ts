import { isElementNode, type ElementNode } from "@openuidev/lang-core";

import { codeFence, plainLine, plainParagraphs, tableCell } from "./markdownEscape.ts";

/** Thrown for anything the converter will not guess at; the whole block then stays code. */
const bail = (): never => {
  throw new Error("openui block left as code");
};

const STEP_MARKS = { done: "✓", failed: "✗", active: "→", todo: "○" } as const;
const CALLOUT_LABELS = {
  info: "Note",
  success: "Success",
  warning: "Warning",
  danger: "Error",
} as const;

/** Markdown text, or list items whose bullet is picked so two lists in a row stay two lists. */
type Chunk = string | { readonly bullets: ReadonlyArray<string>; readonly ordered?: boolean };

const str = (value: unknown): string => (typeof value === "string" ? value : bail());
const optStr = (value: unknown): string | undefined =>
  value === undefined || value === null ? undefined : str(value);
const num = (value: unknown): number => (typeof value === "number" ? value : bail());
const list = (value: unknown): ReadonlyArray<unknown> =>
  value === undefined || value === null ? [] : Array.isArray(value) ? value : bail();
const element = (value: unknown): ElementNode =>
  isElementNode(value) && !value.partial ? value : bail();
const elementsOf = (value: unknown, typeName: string): ReadonlyArray<ElementNode> =>
  list(value).map((item) => {
    const node = element(item);
    return node.typeName === typeName ? node : bail();
  });
const pick = <K extends string>(value: unknown, keys: ReadonlyArray<K>): K | undefined => {
  const text = optStr(value);
  if (text === undefined) return undefined;
  return keys.find((key) => key === text) ?? bail();
};

/**
 * Markdown any client can show for a parsed Hub OpenUI program, in the order the card draws it.
 * Text goes through escaping only; no component ever produces a link, an image or HTML.
 */
export function programMarkdown(root: ElementNode): string {
  const line = plainLine;
  const cell = tableCell;

  const table = (columns: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>) => {
    if (columns.length === 0) return bail();
    const row = (cells: ReadonlyArray<string>) =>
      `| ${columns.map((_, index) => cells[index] ?? "").join(" | ")} |`;
    return [row(columns), `| ${columns.map(() => "---").join(" | ")} |`, ...rows.map(row)].join(
      "\n",
    );
  };

  const text = (node: ElementNode): string[] => {
    const tone = pick(node.props.tone, ["muted", "strong"]);
    const mark = tone === "strong" ? "**" : tone === "muted" ? "*" : "";
    return plainParagraphs(str(node.props.text)).map((paragraph) => `${mark}${paragraph}${mark}`);
  };

  const items = (node: ElementNode): Chunk => {
    const entries = list(node.props.items).map((item) => line(str(item), true));
    return { bullets: entries, ordered: node.props.ordered === true };
  };

  const cellText = (value: unknown): string =>
    value === null || value === undefined
      ? ""
      : typeof value === "number"
        ? Number.isFinite(value)
          ? String(value)
          : ""
        : cell(str(value));

  const tableBlock = (node: ElementNode): string => {
    const columns = list(node.props.columns).map((column) => cell(str(column)));
    const rows = list(node.props.rows).map((row) => list(row).map(cellText));
    return table(columns, rows);
  };

  const facts = (node: ElementNode): Chunk => ({
    bullets: elementsOf(node.props.items, "Fact").map((fact) => {
      const label = line(str(fact.props.label));
      const value = line(str(fact.props.value), label === "");
      const tone = pick(fact.props.tone, ["info", "success", "warning", "danger"]);
      const note = tone === "warning" || tone === "danger" ? ` (${tone})` : "";
      return `${label === "" ? "" : `**${label}:** `}${value}${note}`.trimEnd();
    }),
  });

  const steps = (node: ElementNode): Chunk => ({
    bullets: elementsOf(node.props.items, "Step").map((step) => {
      const mark =
        STEP_MARKS[pick(step.props.status, ["done", "active", "todo", "failed"]) ?? "todo"];
      const detail = optStr(step.props.detail);
      const title = line(str(step.props.title));
      const more = detail === undefined || detail.trim() === "" ? "" : ` (${line(detail)})`;
      return `${mark} ${title}${more}`;
    }),
  });

  const callout = (node: ElementNode): string => {
    const tone = pick(node.props.tone, ["info", "success", "warning", "danger"]);
    const title = line(optStr(node.props.title) ?? "");
    const label = title !== "" ? title : tone === undefined ? "" : CALLOUT_LABELS[tone];
    const body = plainParagraphs(str(node.props.text));
    const lines = [...(label === "" ? [] : [`**${label}**`, ""]), ...body.flatMap((p) => [p, ""])];
    return lines
      .slice(0, -1)
      .map((entry) => (entry === "" ? ">" : `> ${entry}`))
      .join("\n");
  };

  const chart = (node: ElementNode): string => {
    const labels = list(node.props.labels).map(str);
    const series = elementsOf(node.props.series, "Series").map((entry) => ({
      name: str(entry.props.name),
      values: list(entry.props.values).map(num),
    }));
    const title = line(optStr(node.props.title) ?? "");
    const kind = pick(node.props.kind, ["bar", "line"]) ?? "bar";
    const caption = title === "" ? `*${kind === "line" ? "Line" : "Bar"} chart*` : `**${title}**`;
    const grid = table(
      ["Label", ...series.map((entry) => cell(entry.name))],
      labels.map((label, index) => [
        cell(label),
        ...series.map((entry) => {
          const value = entry.values[index];
          return value === undefined || !Number.isFinite(value) ? "" : String(value);
        }),
      ]),
    );
    return `${caption}\n\n${grid}`;
  };

  const code = (node: ElementNode): string => {
    return codeFence(str(node.props.text), optStr(node.props.language));
  };

  const form = (node: ElementNode): Chunk[] => {
    const fields = elementsOf(node.props.fields, "Field").map((field) => {
      const kind = pick(field.props.kind, ["text", "textarea", "select", "checkbox"]) ?? "text";
      const options = list(field.props.options).map((option) => line(str(option)));
      const detail = [
        kind === "select"
          ? options.length > 0
            ? `choose one of: ${options.join(", ")}`
            : "choose one"
          : kind === "checkbox"
            ? "yes or no"
            : kind === "textarea"
              ? "long text"
              : "text",
        ...(field.props.required === true ? ["required"] : []),
      ];
      return `${line(str(field.props.label), true)} (${detail.join("; ")})`;
    });
    return fields.length === 0 ? [] : ["*Fill in:*", { bullets: fields }];
  };

  const options = (buttons: ReadonlyArray<ElementNode>): string => {
    const labels = buttons.map((button) => line(str(button.props.label))).filter((l) => l !== "");
    return labels.length === 0 ? "" : `*Options: ${labels.join(", ")}*`;
  };

  const tabs = (node: ElementNode): Chunk[] =>
    elementsOf(node.props.items, "Tab").flatMap((tab) => [
      `#### ${line(str(tab.props.label))}`,
      ...blocks(list(tab.props.children).map(element)),
    ]);

  const block = (node: ElementNode): Chunk[] => {
    switch (node.typeName) {
      case "Text":
        return text(node);
      case "List":
        return [items(node)];
      case "Table":
        return [tableBlock(node)];
      case "Facts":
        return [facts(node)];
      case "Steps":
        return [steps(node)];
      case "Callout":
        return [callout(node)];
      case "Chart":
        return [chart(node)];
      case "Code":
        return [code(node)];
      case "Tabs":
        return tabs(node);
      case "Form":
        return form(node);
      default:
        return bail();
    }
  };

  function blocks(nodes: ReadonlyArray<ElementNode>): string[] {
    const chunks: Chunk[] = [];
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index]!;
      if (node.typeName !== "Button") {
        chunks.push(...block(node));
        continue;
      }
      const group = [node];
      while (nodes[index + 1]?.typeName === "Button") group.push(nodes[++index]!);
      chunks.push(options(group));
    }
    let alternate = false;
    let previous: "bullets" | "numbers" | null = null;
    return chunks.flatMap((chunk) => {
      if (typeof chunk === "string") {
        previous = null;
        return chunk === "" ? [] : [chunk];
      }
      const kind = chunk.ordered === true ? "numbers" : "bullets";
      alternate = previous === kind && !alternate;
      previous = kind;
      const mark = (index: number) =>
        chunk.ordered === true ? `${index + 1}${alternate ? ")" : "."}` : alternate ? "*" : "-";
      return chunk.bullets.length === 0
        ? []
        : [chunk.bullets.map((entry, index) => `${mark(index)} ${entry}`).join("\n")];
    });
  }

  if (root.typeName !== "Card") return bail();
  const title = line(optStr(root.props.title) ?? "");
  const chunks = [
    ...(title === "" ? [] : [`### ${title}`]),
    ...blocks(list(root.props.children).map(element)),
  ];
  return chunks.length === 0 ? bail() : chunks.join("\n\n");
}
