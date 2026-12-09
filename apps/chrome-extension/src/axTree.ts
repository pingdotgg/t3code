/** The whole tree goes to the server, which shows the agent a capped view or a diff. */
const MAX_TREE_CHARS = 1_000_000;
const MAX_NAME_CHARS = 120;
const UNNAMED_SKIPPED_ROLES = new Set(["none", "generic", "presentation"]);
const SKIPPED_ROLES = new Set(["InlineTextBox", "LineBreak"]);
const FLAG_STATES = ["focused", "disabled", "selected", "required", "pressed", "modal"];
const STEPPED_ROLES = new Set(["slider", "spinbutton"]);

interface AXValue {
  readonly value?: unknown;
}
export interface AXNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: AXValue;
  readonly name?: AXValue;
  readonly value?: AXValue;
  readonly properties?: ReadonlyArray<{ readonly name: string; readonly value: AXValue }>;
  readonly childIds?: ReadonlyArray<string>;
  readonly parentId?: string;
  readonly backendDOMNodeId?: number;
}

const property = (node: AXNode, name: string) =>
  node.properties?.find((entry) => entry.name === name)?.value.value;

/** Actions `secondary` can invoke on a node, as its tree line lists them. */
export const secondaryActions = (node: AXNode): ReadonlyArray<string> => {
  if (property(node, "disabled") === true) return [];
  const actions: string[] = [];
  const expanded = property(node, "expanded");
  if (expanded === true) actions.push("collapse");
  if (expanded === false) actions.push("expand");
  if (STEPPED_ROLES.has(String(node.role?.value ?? ""))) actions.push("increment", "decrement");
  const popup = property(node, "hasPopup");
  if (expanded === undefined && popup !== undefined && popup !== "false" && popup !== false) {
    actions.push("showMenu");
  }
  return actions;
};

const quote = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return JSON.stringify(flat.length > MAX_NAME_CHARS ? `${flat.slice(0, MAX_NAME_CHARS)}…` : flat);
};

const states = (node: AXNode) => {
  let out = "";
  for (const name of FLAG_STATES) if (property(node, name) === true) out += ` ${name}`;
  const checked = property(node, "checked");
  if (checked === "true" || checked === true) out += " checked";
  if (checked === "mixed") out += " checked=mixed";
  const expanded = property(node, "expanded");
  if (expanded === true) out += " expanded";
  if (expanded === false) out += " collapsed";
  const invalid = property(node, "invalid");
  if (typeof invalid === "string" && invalid !== "false") out += " invalid";
  return out;
};

export interface RenderedTree {
  readonly text: string;
  readonly truncated: boolean;
  /** The document's node, which a navigation replaces. */
  readonly document: string;
}

export const renderTree = (nodes: ReadonlyArray<AXNode>): RenderedTree => {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const root = nodes.find((node) => node.parentId === undefined) ?? nodes[0];
  const lines: string[] = [];
  let length = 0;
  let truncated = false;
  const visit = (node: AXNode, depth: number, parentName: string) => {
    if (truncated) return;
    const role = String(node.role?.value ?? "");
    const name = typeof node.name?.value === "string" ? node.name.value : "";
    const hidden =
      node.ignored === true ||
      SKIPPED_ROLES.has(role) ||
      (UNNAMED_SKIPPED_ROLES.has(role) && name === "") ||
      (role === "StaticText" && (name.trim() === "" || name === parentName));
    if (!hidden) {
      const value =
        node.value?.value === undefined || node.value.value === ""
          ? ""
          : ` value=${quote(String(node.value.value))}`;
      const actions = secondaryActions(node);
      const ref = node.backendDOMNodeId === undefined ? "" : ` [ref=e${node.backendDOMNodeId}]`;
      const label = role === "StaticText" ? "text" : role;
      const line = `${"  ".repeat(depth)}- ${label}${name ? ` ${quote(name)}` : ""}${value}${states(node)}${actions.length === 0 ? "" : ` actions=${actions.join(",")}`}${ref}`;
      if (length + line.length > MAX_TREE_CHARS) {
        truncated = true;
        return;
      }
      lines.push(line);
      length += line.length + 1;
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) visit(child, hidden ? depth : depth + 1, name || parentName);
    }
  };
  if (root) visit(root, 0, "");
  return {
    text: lines.join("\n"),
    truncated,
    document: String(root?.backendDOMNodeId ?? root?.nodeId ?? ""),
  };
};
