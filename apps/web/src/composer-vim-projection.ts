import { Fragment, type Mark, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";

/**
 * The composer as vim reads it: one line per textblock (and per newline inside a code block),
 * one character per chip or other inline atom, and one per leaf block such as a rule.
 */
export interface ComposerVimProjection {
  readonly text: string;
  readonly lineStarts: ReadonlyArray<number>;
  /** The ProseMirror position before each character, plus the end of the last line. */
  readonly positions: ReadonlyArray<number>;
  /** Line-start offsets that begin a new ProseMirror block (not a code newline or hard break). */
  readonly blockBreaks: ReadonlySet<number>;
}

export function isPairedLowSurrogate(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const high = text.charCodeAt(offset - 1);
  const low = text.charCodeAt(offset);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

// Each distinct atom gets one UTF-16 code unit so registers can carry it as text. Lone low
// surrogates never occur in well-formed text, so typed or pasted text cannot be mistaken for one.
const FIRST_ATOM_CODE = 0xdc00;
const LAST_ATOM_CODE = 0xdfff;
const MAX_ATOM_SLOTS = LAST_ATOM_CODE - FIRST_ATOM_CODE + 1;
const ATOM_PATTERN = /[\udc00-\udfff]/;
const atomByCharacter = new Map<string, ProseMirrorNode>();
const characterByAtom = new Map<string, string>();

function isAtomCharacter(character: string): boolean {
  return character.length === 1 && ATOM_PATTERN.test(character);
}

function atomCharacter(node: ProseMirrorNode): string {
  const key = JSON.stringify(node.toJSON());
  const existing = characterByAtom.get(key);
  if (existing) {
    characterByAtom.delete(key);
    characterByAtom.set(key, existing);
    return existing;
  }
  let character: string;
  if (characterByAtom.size < MAX_ATOM_SLOTS) {
    character = String.fromCharCode(FIRST_ATOM_CODE + characterByAtom.size);
  } else {
    const oldestKey = characterByAtom.keys().next().value!;
    character = characterByAtom.get(oldestKey)!;
    characterByAtom.delete(oldestKey);
    // Invalidate cached projections so no document keeps a recycled code pointing at another atom.
    projections = new WeakMap();
  }
  characterByAtom.set(key, character);
  atomByCharacter.set(character, node);
  return character;
}

function containsComposerVimAtom(text: string): boolean {
  return ATOM_PATTERN.test(text);
}

/** The atom a character stands for, when it exists in this schema. */
function composerVimAtom(character: string, schema: Schema): ProseMirrorNode | null {
  const node = atomByCharacter.get(character);
  if (!node) return null;
  if (node.type.schema === schema) return node;
  try {
    return schema.nodeFromJSON(node.toJSON());
  } catch {
    // The plain composer lacks the rich composer's block nodes.
    return null;
  }
}

/** Replaces atom characters with what `describe` writes for each, such as its prompt text. */
export function replaceComposerVimAtoms(
  text: string,
  describe: (node: ProseMirrorNode) => string,
): string {
  if (!containsComposerVimAtom(text)) return text;
  let result = "";
  for (const character of text) {
    if (!isAtomCharacter(character)) {
      result += character;
      continue;
    }
    const node = atomByCharacter.get(character);
    result += node ? describe(node) : "";
  }
  return result;
}

/** Inline content for one line of register text, rebuilding chips from their characters. */
export function composerVimInlineContent(
  text: string,
  schema: Schema,
  marks: ReadonlyArray<Mark> = [],
): Fragment {
  const nodes: ProseMirrorNode[] = [];
  let run = "";
  const flush = () => {
    if (run) nodes.push(schema.text(run, marks));
    run = "";
  };
  for (const character of text) {
    if (!isAtomCharacter(character)) {
      run += character;
      continue;
    }
    flush();
    const node = composerVimAtom(character, schema);
    if (node?.isInline) nodes.push(node);
  }
  flush();
  return Fragment.from(nodes);
}

let projections = new WeakMap<ProseMirrorNode, ComposerVimProjection>();

export function projectComposerVimDocument(doc: ProseMirrorNode): ComposerVimProjection {
  const cached = projections.get(doc);
  if (cached) return cached;
  let text = "";
  const positions: number[] = [];
  const blockBreaks = new Set<number>();
  let lineEnd: number | null = null;
  const startLine = () => {
    if (lineEnd === null) return;
    text += "\n";
    positions.push(lineEnd);
    blockBreaks.add(text.length);
  };
  doc.descendants((node, position) => {
    if (node.isTextblock) {
      startLine();
      node.forEach((child, offset) => {
        const start = position + 1 + offset;
        if (child.isText) {
          text += child.text!;
          for (let index = 0; index < child.text!.length; index += 1) positions.push(start + index);
          return;
        }
        text += child.type.name === "hardBreak" ? "\n" : atomCharacter(child);
        positions.push(start);
      });
      lineEnd = position + 1 + node.content.size;
      return false;
    }
    if (node.isLeaf && node.isBlock) {
      startLine();
      text += atomCharacter(node);
      positions.push(position);
      lineEnd = position + node.nodeSize;
      return false;
    }
    return true;
  });
  positions.push(lineEnd ?? 0);
  const lineStarts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lineStarts.push(index + 1);
  }
  const projection = { text, lineStarts, positions, blockBreaks };
  projections.set(doc, projection);
  return projection;
}

/** The first offset at or after a ProseMirror position. */
export function composerVimOffset(projection: ComposerVimProjection, position: number): number {
  const { positions } = projection;
  let low = 0;
  let high = positions.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positions[middle]! < position) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function composerVimPosition(projection: ComposerVimProjection, offset: number): number {
  const { positions } = projection;
  return positions[Math.max(0, Math.min(offset, positions.length - 1))]!;
}
