const MAX_LCS_CELLS = 1_500_000;
const T3_REF_PATTERN = /\[ref=(t3-[a-zA-Z0-9-]+-)((?:f\d+)?e\d+)\]/g;

/**
 * Extracts the single server-browser ref generation prefix (e.g. `t3-abcd1234-2-`) from an
 * accessibility tree, or `null` if none or mixed prefixes appear.
 */
export function extractSnapshotRefPrefix(value: Readonly<Record<string, unknown>>): string | null {
  const tree = value.accessibilityTree;
  if (typeof tree !== "string") return null;
  let found: string | null = null;
  for (const match of tree.matchAll(T3_REF_PATTERN)) {
    const prefix = match[1]!;
    if (found === null) {
      found = prefix;
    } else if (found !== prefix) {
      return null;
    }
  }
  return found;
}

/**
 * Strips server-browser ref generation prefixes (`[ref=t3-<gen>-eN]` -> `[ref=eN]`) so unchanged
 * snapshots match and diffs omit generation-only churn.
 */
export function normalizeSnapshotForDiff(
  value: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const tree = value.accessibilityTree;
  if (typeof tree !== "string") return value;
  const normalizedTree = tree.replace(T3_REF_PATTERN, "[ref=$2]");
  if (normalizedTree === tree) return value;
  return { ...value, accessibilityTree: normalizedTree };
}

export function snapshotToDiffLines(
  value: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> {
  const lines: string[] = [];
  const multilineKeys = new Set(["visibleText", "accessibilityTree"]);
  const arrayKeys = new Set(["consoleEntries", "networkEntries", "actionTimeline"]);

  for (const [key, entry] of Object.entries(value)) {
    if (multilineKeys.has(key) || arrayKeys.has(key) || entry === undefined) continue;
    lines.push(`${key}: ${JSON.stringify(entry)}`);
  }

  for (const key of ["visibleText", "accessibilityTree"] as const) {
    const entry = value[key];
    if (typeof entry !== "string") continue;
    lines.push(`## ${key}`);
    lines.push(...entry.split("\n"));
  }

  for (const key of ["consoleEntries", "networkEntries", "actionTimeline"] as const) {
    const entry = value[key];
    if (!Array.isArray(entry) || entry.length === 0) continue;
    lines.push(`## ${key}`);
    for (const item of entry) {
      lines.push(JSON.stringify(item));
    }
  }

  return lines;
}

type DiffOp =
  | { readonly type: "equal"; readonly prevIdx: number; readonly currIdx: number }
  | { readonly type: "delete"; readonly prevIdx: number }
  | { readonly type: "insert"; readonly currIdx: number };

function diffMiddleSlice(
  previous: ReadonlyArray<string>,
  current: ReadonlyArray<string>,
  prevOffset: number,
  currOffset: number,
): ReadonlyArray<DiffOp> {
  const m = previous.length;
  const n = current.length;
  if (m === 0) return current.map((_, j) => ({ type: "insert", currIdx: currOffset + j }));
  if (n === 0) return previous.map((_, i) => ({ type: "delete", prevIdx: prevOffset + i }));
  if (m * n > MAX_LCS_CELLS) {
    return [
      ...previous.map((_, i): DiffOp => ({ type: "delete", prevIdx: prevOffset + i })),
      ...current.map((_, j): DiffOp => ({ type: "insert", currIdx: currOffset + j })),
    ];
  }

  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOffset = i * width;
    const nextRowOffset = (i + 1) * width;
    const prevLine = previous[i];
    for (let j = n - 1; j >= 0; j -= 1) {
      if (prevLine === current[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (previous[i] === current[j]) {
      ops.push({ type: "equal", prevIdx: prevOffset + i, currIdx: currOffset + j });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      ops.push({ type: "delete", prevIdx: prevOffset + i });
      i += 1;
    } else {
      ops.push({ type: "insert", currIdx: currOffset + j });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: "delete", prevIdx: prevOffset + i });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: "insert", currIdx: currOffset + j });
    j += 1;
  }
  return ops;
}

export function computeCompactUnifiedDiff(
  previous: ReadonlyArray<string>,
  current: ReadonlyArray<string>,
  options?: {
    readonly contextLines?: number | undefined;
    readonly previousDisplay?: ReadonlyArray<string> | undefined;
    readonly currentDisplay?: ReadonlyArray<string> | undefined;
  },
): string | null {
  const contextLines = options?.contextLines ?? 2;
  const previousDisplay = options?.previousDisplay ?? previous;
  const currentDisplay = options?.currentDisplay ?? current;

  let prefix = 0;
  const minLen = Math.min(previous.length, current.length);
  while (prefix < minLen && previous[prefix] === current[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    previous[previous.length - 1 - suffix] === current[current.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  if (prefix + suffix === previous.length && prefix + suffix === current.length) {
    return null;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: "equal", prevIdx: i, currIdx: i });
  }
  ops.push(
    ...diffMiddleSlice(
      previous.slice(prefix, previous.length - suffix),
      current.slice(prefix, current.length - suffix),
      prefix,
      prefix,
    ),
  );
  for (let k = 0; k < suffix; k += 1) {
    ops.push({
      type: "equal",
      prevIdx: previous.length - suffix + k,
      currIdx: current.length - suffix + k,
    });
  }

  // Group changed ops with surrounding context into compact unified hunks.
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.type !== "equal") changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return null;

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length, idx + contextLines + 1);
    const last = hunks.at(-1);
    if (last !== undefined && start <= last.end) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const out: string[] = [];
  for (const hunk of hunks) {
    let oldStart = 1;
    let newStart = 1;
    for (let idx = 0; idx < hunk.start; idx += 1) {
      const op = ops[idx]!;
      if (op.type !== "insert") oldStart += 1;
      if (op.type !== "delete") newStart += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let idx = hunk.start; idx < hunk.end; idx += 1) {
      const op = ops[idx]!;
      if (op.type === "equal") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${currentDisplay[op.currIdx]!}`);
      } else if (op.type === "delete") {
        oldCount += 1;
        body.push(`-${previousDisplay[op.prevIdx]!}`);
      } else {
        newCount += 1;
        body.push(`+${currentDisplay[op.currIdx]!}`);
      }
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return out.join("\n");
}
