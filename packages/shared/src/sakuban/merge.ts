export type MergeChoice = "mine" | "theirs" | "both";

export interface MergeConflict {
  base: string;
  mine: string;
  theirs: string;
  mineDeleted: boolean;
  theirsDeleted: boolean;
}

export type MergeResult =
  | { clean: true; text: string }
  | { clean: false; conflicts: MergeConflict[] };

interface Region {
  baseStart: number;
  baseEnd: number;
  sideStart: number;
  sideEnd: number;
}

interface Group {
  start: number;
  end: number;
  mine: Region[];
  theirs: Region[];
}

type Piece =
  | { kind: "stable" | "mine" | "theirs"; lines: string[] }
  | { kind: "conflict"; base: string[]; mine: string[]; theirs: string[] };

interface DiffPart {
  value: string[];
  added?: boolean;
  removed?: boolean;
}

function diffArrays(oldArr: readonly string[], newArr: readonly string[]): DiffPart[] {
  const n = oldArr.length;
  const m = newArr.length;
  let prefix = 0;
  while (prefix < n && prefix < m && oldArr[prefix] === newArr[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    oldArr[n - 1 - suffix] === newArr[m - 1 - suffix]
  )
    suffix++;

  const parts: DiffPart[] = [];
  if (prefix > 0) parts.push({ value: oldArr.slice(0, prefix) });

  const a = oldArr.slice(prefix, n - suffix);
  const b = newArr.slice(prefix, m - suffix);
  const la = a.length;
  const lb = b.length;

  if (la === 0 && lb > 0) {
    parts.push({ value: b, added: true });
  } else if (lb === 0 && la > 0) {
    parts.push({ value: a, removed: true });
  } else if (la > 0 && lb > 0) {
    const dp = new Int32Array((la + 1) * (lb + 1));
    const stride = lb + 1;
    for (let i = la - 1; i >= 0; i--) {
      for (let j = lb - 1; j >= 0; j--) {
        dp[i * stride + j] =
          a[i] === b[j]
            ? (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1
            : Math.max(dp[(i + 1) * stride + j] ?? 0, dp[i * stride + (j + 1)] ?? 0);
      }
    }

    const push = (kind: "same" | "added" | "removed", line: string) => {
      const last = parts[parts.length - 1];
      if (
        last &&
        ((kind === "same" && !last.added && !last.removed) ||
          (kind === "added" && last.added) ||
          (kind === "removed" && last.removed))
      ) {
        last.value.push(line);
      } else if (kind === "same") {
        parts.push({ value: [line] });
      } else if (kind === "added") {
        parts.push({ value: [line], added: true });
      } else {
        parts.push({ value: [line], removed: true });
      }
    };

    let i = 0;
    let j = 0;
    while (i < la && j < lb) {
      if (a[i] === b[j]) {
        push("same", a[i]!);
        i++;
        j++;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
        push("removed", a[i]!);
        i++;
      } else {
        push("added", b[j]!);
        j++;
      }
    }
    while (i < la) {
      push("removed", a[i]!);
      i++;
    }
    while (j < lb) {
      push("added", b[j]!);
      j++;
    }
  }

  if (suffix > 0) {
    const tail = oldArr.slice(n - suffix);
    const last = parts[parts.length - 1];
    if (last && !last.added && !last.removed) last.value.push(...tail);
    else parts.push({ value: tail });
  }
  return parts;
}

const linesOf = (text: string): string[] => (text === "" ? [] : text.split("\n"));

const insertion = (region: Region): boolean => region.baseStart === region.baseEnd;

const sameLines = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((line, index) => line === b[index]);

function changes(base: readonly string[], side: readonly string[]): Region[] {
  const found: Region[] = [];
  let atBase = 0;
  let atSide = 0;
  let open: Region | null = null;
  for (const part of diffArrays(base, side)) {
    if (part.removed || part.added) {
      open ??= { baseStart: atBase, baseEnd: atBase, sideStart: atSide, sideEnd: atSide };
      if (part.removed) atBase += part.value.length;
      else atSide += part.value.length;
      open.baseEnd = atBase;
      open.sideEnd = atSide;
    } else {
      if (open) {
        found.push(open);
        open = null;
      }
      atBase += part.value.length;
      atSide += part.value.length;
    }
  }
  if (open) found.push(open);
  return found;
}

function joins(group: Group, region: Region): boolean {
  if (group.start === group.end) return insertion(region) && region.baseStart === group.start;
  if (insertion(region)) return group.start < region.baseStart && region.baseStart < group.end;
  return region.baseStart < group.end && group.start < region.baseEnd;
}

function groupsOf(mine: readonly Region[], theirs: readonly Region[]): Group[] {
  const groups: Group[] = [];
  let i = 0;
  let j = 0;
  const grow = (group: Group, region: Region, side: "mine" | "theirs"): void => {
    group[side].push(region);
    group.start = Math.min(group.start, region.baseStart);
    group.end = Math.max(group.end, region.baseEnd);
  };
  while (i < mine.length || j < theirs.length) {
    const group: Group = {
      start: Number.POSITIVE_INFINITY,
      end: Number.NEGATIVE_INFINITY,
      mine: [],
      theirs: [],
    };
    const m = mine[i];
    const t = theirs[j];
    const takeMine =
      m !== undefined &&
      (t === undefined ||
        m.baseStart < t.baseStart ||
        (m.baseStart === t.baseStart && (insertion(m) || !insertion(t))));
    if (takeMine) {
      grow(group, m, "mine");
      i++;
    } else {
      grow(group, t!, "theirs");
      j++;
    }
    let grown = true;
    while (grown) {
      grown = false;
      const nextMine = mine[i];
      if (nextMine && joins(group, nextMine)) {
        grow(group, nextMine, "mine");
        i++;
        grown = true;
      }
      const nextTheirs = theirs[j];
      if (nextTheirs && joins(group, nextTheirs)) {
        grow(group, nextTheirs, "theirs");
        j++;
        grown = true;
      }
    }
    groups.push(group);
  }
  return groups;
}

function sideLines(
  base: readonly string[],
  side: readonly string[],
  regions: readonly Region[],
  start: number,
  end: number,
): string[] {
  const out: string[] = [];
  let at = start;
  for (const region of regions) {
    if (region.baseStart > at) {
      const upto = Math.min(region.baseStart, end);
      out.push(...base.slice(at, upto));
      at = upto;
    }
    out.push(...side.slice(region.sideStart, region.sideEnd));
    if (region.baseEnd > at) at = Math.min(region.baseEnd, end);
  }
  if (at < end) out.push(...base.slice(at, end));
  return out;
}

function plan(
  baseText: string,
  mineText: string,
  theirsText: string,
): { pieces: Piece[]; conflicts: MergeConflict[] } {
  const base = linesOf(baseText);
  const mine = linesOf(mineText);
  const theirs = linesOf(theirsText);
  if (mineText === baseText) return { pieces: [{ kind: "theirs", lines: theirs }], conflicts: [] };
  if (theirsText === baseText) return { pieces: [{ kind: "mine", lines: mine }], conflicts: [] };
  if (mineText === theirsText) return { pieces: [{ kind: "mine", lines: mine }], conflicts: [] };

  const pieces: Piece[] = [];
  const conflicts: MergeConflict[] = [];
  let at = 0;
  for (const group of groupsOf(changes(base, mine), changes(base, theirs))) {
    if (group.start > at) pieces.push({ kind: "stable", lines: base.slice(at, group.start) });
    const mineSide = sideLines(base, mine, group.mine, group.start, group.end);
    const theirSide = sideLines(base, theirs, group.theirs, group.start, group.end);
    if (group.mine.length === 0) {
      pieces.push({ kind: "theirs", lines: theirSide });
    } else if (group.theirs.length === 0) {
      pieces.push({ kind: "mine", lines: mineSide });
    } else if (sameLines(mineSide, theirSide)) {
      pieces.push({ kind: "mine", lines: mineSide });
    } else {
      const region = {
        base: base.slice(group.start, group.end).join("\n"),
        mine: mineSide.join("\n"),
        theirs: theirSide.join("\n"),
        mineDeleted: mineSide.length === 0,
        theirsDeleted: theirSide.length === 0,
      };
      conflicts.push(region);
      pieces.push({
        kind: "conflict",
        base: base.slice(group.start, group.end),
        mine: mineSide,
        theirs: theirSide,
      });
    }
    at = group.end;
  }
  if (at < base.length) pieces.push({ kind: "stable", lines: base.slice(at) });
  return { pieces, conflicts };
}

export function merge(base: string, mine: string, theirs: string): MergeResult {
  const { pieces, conflicts } = plan(base, mine, theirs);
  if (conflicts.length > 0) return { clean: false, conflicts };
  const lines: string[] = [];
  for (const piece of pieces) {
    if (piece.kind !== "conflict") lines.push(...piece.lines);
  }
  return { clean: true, text: lines.join("\n") };
}

export function resolveMerge(
  base: string,
  mine: string,
  theirs: string,
  choices: readonly MergeChoice[],
): string {
  const { pieces } = plan(base, mine, theirs);
  const lines: string[] = [];
  let next = 0;
  for (const piece of pieces) {
    if (piece.kind !== "conflict") {
      lines.push(...piece.lines);
      continue;
    }
    const choice = choices[next++];
    if (choice === undefined) throw new RangeError("Every overlapping part needs a choice.");
    if (choice === "mine") lines.push(...piece.mine);
    else if (choice === "theirs") lines.push(...piece.theirs);
    else lines.push(...piece.mine, ...piece.theirs);
  }
  if (next !== choices.length)
    throw new RangeError("There are more choices than overlapping parts.");
  return lines.join("\n");
}
