import { type PatchFile, splitPatchByFile } from "../../domain/patch.ts";

const TRANSPORT_TRUNCATED = "\n… output truncated for transport";

const recorded = (value: string) =>
  value.endsWith(TRANSPORT_TRUNCATED)
    ? { text: value.slice(0, -TRANSPORT_TRUNCATED.length), truncated: true }
    : { text: value, truncated: false };

/** One tool call's recorded edit, as the timeline passes it. */
export interface ToolCallEdit {
  readonly fileName: string;
  readonly diffStr: string;
  readonly oldStr: string;
  readonly newStr: string;
}

interface ToolCallDiff {
  readonly files: ReadonlyArray<PatchFile>;
  readonly content: { readonly before: string; readonly after: string } | null;
  readonly truncated: boolean;
}

// As apps/web: splitting a rewritten file's patch takes tens of ms, and each view asks again.
const toolCallDiffs = new WeakMap<
  ToolCallEdit,
  { readonly workspaceRoot: string | undefined; readonly diff: ToolCallDiff }
>();

/**
 * apps/web's toolCallDiff, for what the timeline keeps of a tool call: its patch as files, or the
 * recorded file content when the provider left no patch. A bare hunk gets the file's header.
 */
export const toolCallDiff = (edit: ToolCallEdit, workspaceRoot?: string): ToolCallDiff => {
  const known = toolCallDiffs.get(edit);
  if (known !== undefined && known.workspaceRoot === workspaceRoot) return known.diff;
  const diff = buildToolCallDiff(edit, workspaceRoot);
  toolCallDiffs.set(edit, { workspaceRoot, diff });
  return diff;
};

const buildToolCallDiff = (edit: ToolCallEdit, workspaceRoot: string | undefined): ToolCallDiff => {
  const diff = recorded(edit.diffStr);
  const before = recorded(edit.oldStr);
  const after = recorded(edit.newStr);
  const truncated = diff.truncated || before.truncated || after.truncated;
  // A cut inside a later file's header leaves a section without a hunk, which parses as a nameless file.
  const lastHeader = diff.text.lastIndexOf("\ndiff --git ");
  const patch = (
    diff.truncated && lastHeader >= 0 && !diff.text.includes("\n@@", lastHeader)
      ? diff.text.slice(0, lastHeader + 1)
      : diff.text
  ).trimStart();
  if (patch.length === 0) {
    return {
      files: [],
      content:
        before.text.length > 0 || after.text.length > 0
          ? { before: before.text, after: after.text }
          : null,
      truncated,
    };
  }
  // As apps/web, text with no hunk, such as a declined edit's message, is no patch: it shows as text.
  if (!patch.startsWith("diff --git ") && !patch.startsWith("--- ") && !/^@@ /m.test(patch)) {
    return { files: [], content: null, truncated };
  }
  const header = `diff --git ${gitSide("a", edit.fileName)} ${gitSide("b", edit.fileName)}\n`;
  const whole = patch.startsWith("diff --git ")
    ? patch
    : patch.startsWith("--- ")
      ? withSectionHeaders(patch)
      : `${header}--- ${gitSide("a", edit.fileName)}\n+++ ${gitSide("b", edit.fileName)}\n${patch}`;
  return {
    files: splitPatchByFile(relativeHeaderPaths(whole, workspaceRoot)),
    content: null,
    truncated,
  };
};

// Git quotes a name with spaces or quotes; the patch parser reads it the same way.
const gitSide = (prefix: "a" | "b", name: string) =>
  /[\s"]/.test(name) ? JSON.stringify(`${prefix}/${name}`) : `${prefix}/${name}`;

/**
 * ACP joins files with an empty line and no `diff --git`, which the panel splits files by, so each
 * `---`/`+++` pair at the start or after an empty line gets one, named from its own lines.
 */
function withSectionHeaders(patch: string) {
  const lines = patch.split("\n");
  const named = (line: string) => {
    const name = line.slice(4).split("\t")[0]!.trim();
    const bare = name.startsWith('"') ? name : name.replace(/^[ab]\//, "");
    return bare === "/dev/null" ? null : bare.startsWith('"') ? bare.slice(1, -1) : bare;
  };
  return lines
    .flatMap((line, index) => {
      const next = lines[index + 1];
      if (
        !line.startsWith("--- ") ||
        next === undefined ||
        !next.startsWith("+++ ") ||
        (index > 0 && lines[index - 1] !== "" && lines[index - 1] !== "\r")
      ) {
        return [line];
      }
      const before = named(line);
      const after = named(next);
      const name = after ?? before ?? "";
      return [`diff --git ${gitSide("a", before ?? name)} ${gitSide("b", after ?? name)}`, line];
    })
    .join("\n");
}

/**
 * apps/web's relativeHeaderPaths: Claude records absolute paths, so files under the workspace are
 * named relative to it, as other diffs do. Only headers change: from the start, `diff --git`,
 * `Index:`, or `---`/`+++` after an empty line.
 */
function relativeHeaderPaths(patch: string, workspaceRoot: string | undefined) {
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(workspaceRoot ?? "");
  const segments = workspaceRoot?.split(windows ? /[\\/]+/ : /\/+/);
  while (segments?.at(-1) === "") segments.pop();
  if (!patch || !segments?.some(Boolean)) return patch;
  // A matching POSIX header must contain the last workspace segment, raw or Git-quoted.
  const leaf = segments.at(-1) ?? "";
  if (!windows && !patch.includes(leaf) && !patch.includes(JSON.stringify(leaf).slice(1, -1)))
    return patch;
  const separator = windows ? String.raw`[\\/]+` : "/+";
  const headerPrefix = (quoted: boolean) => {
    const root = segments
      .map((segment) => (quoted ? JSON.stringify(segment).slice(1, -1) : segment))
      .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(separator);
    return new RegExp(`^(${quoted ? '"' : ""}(?:[ab]/)?)${root}${separator}`, windows ? "i" : "");
  };
  const rawPrefix = headerPrefix(false);
  const quotedPrefix = headerPrefix(true);
  const relative = (name: string) =>
    name.replace(name.startsWith('"') ? quotedPrefix : rawPrefix, "$1");
  let inHeader = true;
  return patch
    .split("\n")
    .map((line, index, lines) => {
      if (line.startsWith("diff --git ")) {
        inHeader = true;
        // Split the names as the patch parser does, so a name containing a space stays whole.
        const names =
          /^diff --git ("a\/(?:[^"\\]|\\.)*"|a\/.+?) ("b\/(?:[^"\\]|\\.)*"|b\/.+?)(\r?)$/.exec(
            line,
          );
        return names ? `diff --git ${relative(names[1]!)} ${relative(names[2]!)}${names[3]}` : line;
      }
      if (line.startsWith("Index: ")) {
        inHeader = true;
        return "Index: " + relative(line.slice("Index: ".length));
      }
      if (line.startsWith("@@")) inHeader = false;
      else if (
        (lines[index - 1] === "" || lines[index - 1] === "\r") &&
        line.startsWith("--- ") &&
        lines[index + 1]?.startsWith("+++ ")
      )
        inHeader = true;
      const name = inHeader ? /^(---|\+\+\+)(\s+)(.*)$/s.exec(line) : null;
      return name ? `${name[1]}${name[2]}${relative(name[3]!)}` : line;
    })
    .join("\n");
}
