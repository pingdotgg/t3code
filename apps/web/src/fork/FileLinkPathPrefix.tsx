import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useLayoutEffect, useRef } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { observeResize } from "../lib/observeResize";
import { serverEnvironment } from "../state/server";
import { type FileLinkPathMeta, fileLinkPathPrefix, repeatedFileNames } from "./fileLinkPathDepth";

// Only the home string and the OS flag, so other config updates do not re-render every message.
const serverHomeAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make(
    (get) => get(serverEnvironment.configValueAtom(environmentId))?.homeDirectory || null,
  ).pipe(Atom.withLabel(`file-link-server-home:${environmentId}`)),
);
const serverWindowsAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.platform.os === "windows",
  ).pipe(Atom.withLabel(`file-link-server-windows:${environmentId}`)),
);

export function useFileLinkPrefix(
  parentSuffixByPath: ReadonlyMap<string, string>,
  environmentId: EnvironmentId | null,
) {
  const depth = useClientSettings((settings) => settings.fileLinkPathDepth);
  const home = useAtomValue(serverHomeAtom(environmentId));
  const windows = useAtomValue(serverWindowsAtom(environmentId));
  const view = { depth, home, windows, repeatedNames: repeatedFileNames(parentSuffixByPath) };
  return (meta: FileLinkPathMeta) => fileLinkPathPrefix(meta, view);
}

/**
 * Renders a file link's folders before the name as selectable DOM text, so selection, copy, and
 * assistant quotes include them. Thread find skips `[data-file-link-prefix]` without breaking the
 * surrounding text run. On overflow, an ellipsis cuts the start of the folders first so the name
 * stays in view.
 */
export function FileLinkPathLabel({
  prefix,
  label,
}: {
  prefix: string | undefined;
  label: string;
}) {
  if (prefix === undefined) return label;
  return <PrefixedFileLinkLabel prefix={prefix} label={label} />;
}

function PrefixedFileLinkLabel({ prefix, label }: { prefix: string; label: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refits the clipped label when either box resizes
  useLayoutEffect(() => {
    const box = boxRef.current;
    const text = textRef.current;
    if (!box || !text) return;
    return observeResize([box, text], () => scheduleFit(box, text));
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refits after commit when label text changes without changing box size
  useLayoutEffect(() => {
    const box = boxRef.current;
    const text = textRef.current;
    if (box && text) scheduleFit(box, text);
  });
  // 1.2em is the chip icon and its gap. Inline boxes only: a flex item would end a
  // triple-click selection at the chip. The text stays left to right, since a right-to-left
  // box maps the pointer at its edges to the wrong end of the text.
  return (
    <span
      ref={boxRef}
      className="group/file-link-label inline-block max-w-[calc(100%-1.2em)] overflow-x-clip whitespace-nowrap align-bottom data-clipped:before:pl-(--file-link-cut-gap) data-clipped:before:text-muted-foreground data-clipped:before:content-['…']"
    >
      <span
        ref={textRef}
        className="inline-block group-data-clipped/file-link-label:[clip-path:inset(-0.25em_0_-0.25em_var(--file-link-cut))] group-data-clipped/file-link-label:[translate:calc(-1*var(--file-link-cut))_0]"
      >
        <span
          data-file-link-prefix=""
          dir="ltr"
          className="text-muted-foreground [unicode-bidi:isolate]"
        >
          {prefix}
        </span>
        <span dir="ltr" className="[unicode-bidi:isolate]">
          {label}
        </span>
      </span>
    </span>
  );
}

// Fits queued in one commit or resize delivery run together in a microtask, still before
// paint, so any number of chips share two layouts.
const pendingFits = new Map<HTMLElement, HTMLElement>();

function scheduleFit(box: HTMLElement, text: HTMLElement) {
  if (pendingFits.size === 0) queueMicrotask(fitPendingLabels);
  pendingFits.set(box, text);
}

// An overflowing label keeps its end in view: an ellipsis replaces the whole characters
// that do not fit, and the text slides left to meet it. A part character's space goes
// before the ellipsis, beyond the text's layout box, so the pointer there lands before
// the text. The box keeps its size, so the observed sizes stay true.
function fitPendingLabels() {
  const fits = [...pendingFits].filter(([box]) => box.isConnected);
  pendingFits.clear();
  const clipped = fits.map(
    ([box, text]) => text.getBoundingClientRect().width > box.getBoundingClientRect().width + 0.5,
  );
  fits.forEach(([box], index) => {
    box.toggleAttribute("data-clipped", clipped[index]);
    box.style.removeProperty("--file-link-cut-gap");
    box.style.removeProperty("--file-link-cut");
  });
  const cuts = fits.map(([box, text], index) => (clipped[index] ? measureCut(box, text) : null));
  fits.forEach(([box], index) => {
    const cut = cuts[index];
    if (!cut) return;
    box.style.setProperty("--file-link-cut-gap", `${cut.hidden - cut.overflow}px`);
    box.style.setProperty("--file-link-cut", `${cut.hidden}px`);
  });
}

// How far the text's end overflows the box, and the width of the text's start the
// ellipsis replaces: the overflow, rounded up to whole characters.
function measureCut(box: HTMLElement, text: HTMLElement) {
  const boxRect = box.getBoundingClientRect();
  const textRect = text.getBoundingClientRect();
  // The ellipsis sits before the text, so at least this much of the text's start must go.
  const overflow = textRect.right - boxRect.right;
  // Hide whole characters, as a native ellipsis does, not a sliver of one.
  // Scan all characters rather than assuming monotonic offsets so RTL folder names work too.
  const range = document.createRange();
  const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
  let hidden = Number.POSITIVE_INFINITY;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    for (let offset = 0; offset < node.length;) {
      const step = (node.data.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1;
      range.setStart(node, offset);
      range.setEnd(node, offset + step);
      const left = range.getBoundingClientRect().left - textRect.left;
      if (left >= overflow && left < hidden) hidden = left;
      offset += step;
    }
  }
  return { overflow, hidden: Number.isFinite(hidden) ? hidden : overflow };
}
