import { Fragment, type Mark, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";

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

// Each distinct atom gets one UTF-16 code unit so registers can carry it as text. Lone low
// surrogates never occur in well-formed text, so typed or pasted text cannot be mistaken for one.
const FIRST_ATOM_CODE = 0xdc00;
const LAST_ATOM_CODE = 0xdfff;
const MAX_ATOM_SLOTS = LAST_ATOM_CODE - FIRST_ATOM_CODE + 1;
// Unicode mode skips the low half of real surrogate pairs.
export const COMPOSER_VIM_ATOM = /[\udc00-\udfff]/gu;
// Projections and registers retain their bindings. Only reuse a slot once neither can read it.
const atomByCharacter = new Map<string, WeakRef<ProseMirrorNode>>();
const characterByAtom = new Map<string, string>();
const atomJsonKeyCache = new WeakMap<ProseMirrorNode, string>();

function atomCharacter(node: ProseMirrorNode, atoms: Set<ProseMirrorNode>): string {
  let key = atomJsonKeyCache.get(node);
  if (key === undefined) {
    key = JSON.stringify(node.toJSON());
    atomJsonKeyCache.set(node, key);
  }
  const existing = characterByAtom.get(key);
  const bound = existing && atomByCharacter.get(existing)?.deref();
  if (existing && bound) {
    atoms.add(bound);
    return existing;
  }
  let character = existing;
  if (!character && characterByAtom.size < MAX_ATOM_SLOTS) {
    character = String.fromCharCode(FIRST_ATOM_CODE + characterByAtom.size);
  }
  if (!character) {
    for (const [oldKey, code] of characterByAtom) {
      if (atomByCharacter.get(code)?.deref()) continue;
      characterByAtom.delete(oldKey);
      character = code;
      break;
    }
    // The object replacement character is never decoded as another chip.
    if (!character) return "\ufffc";
  }
  characterByAtom.set(key, character);
  atomByCharacter.set(character, new WeakRef(node));
  atoms.add(node);
  return character;
}

export function registerAtoms(text: string): ProseMirrorNode[] {
  const atoms = new Set<ProseMirrorNode>();
  for (const match of text.matchAll(COMPOSER_VIM_ATOM)) {
    const node = atomByCharacter.get(match[0])?.deref();
    if (node) atoms.add(node);
  }
  return [...atoms];
}

/** The atom a character stands for, when it exists in this schema. */
function composerVimAtom(character: string, schema: Schema): ProseMirrorNode | null {
  const node = atomByCharacter.get(character)?.deref();
  if (!node) return null;
  if (node.type.schema === schema) return node;
  try {
    return schema.nodeFromJSON(node.toJSON());
  } catch {
    // The plain composer lacks the rich composer's block nodes.
    return null;
  }
}

/** A chip reads as its prompt reference on the clipboard and in code blocks. */
export function expandComposerVimAtoms(text: string): string {
  return text.replace(COMPOSER_VIM_ATOM, (character) => {
    const node = atomByCharacter.get(character)?.deref();
    if (!node) return "";
    const { schema } = node.type;
    const block = node.isInline ? schema.nodes.paragraph!.create(null, node) : node;
    return serializeEditorDoc(schema.topNodeType.create(null, block)).value;
  });
}

/** Inline content for one line of register text, rebuilding chips from their characters. */
export function composerVimInlineContent(
  text: string,
  schema: Schema,
  marks: ReadonlyArray<Mark> = [],
): Fragment {
  const nodes: ProseMirrorNode[] = [];
  let start = 0;
  for (const match of text.matchAll(COMPOSER_VIM_ATOM)) {
    if (start < match.index) nodes.push(schema.text(text.slice(start, match.index), marks));
    const node = composerVimAtom(match[0], schema);
    if (node?.isInline) nodes.push(node);
    start = match.index + 1;
  }
  if (start < text.length) nodes.push(schema.text(text.slice(start), marks));
  return Fragment.from(nodes);
}

const projections = new WeakMap<ProseMirrorNode, ComposerVimProjection>();

export function projectComposerVimDocument(
  doc: ProseMirrorNode,
  cache = true,
): ComposerVimProjection {
  if (cache) {
    const cached = projections.get(doc);
    if (cached) return cached;
  }
  let text = "";
  const atoms = new Set<ProseMirrorNode>();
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
        text += child.type.name === "hardBreak" ? "\n" : atomCharacter(child, atoms);
        positions.push(start);
      });
      lineEnd = position + 1 + node.content.size;
      return false;
    }
    if (node.isLeaf && node.isBlock) {
      startLine();
      text += atomCharacter(node, atoms);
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
  const projection = { text, lineStarts, positions, blockBreaks, atoms };
  if (cache) projections.set(doc, projection);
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
