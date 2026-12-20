import { resolveTranscriptCommit } from "@t3tools/client-runtime/voice-input";
import type { SpeechStreamText } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../hooks/useLocalStorage";
import { useMediaQuery } from "../hooks/useMediaQuery";

const VOICE_LIVE_PREVIEW_STORAGE_KEY = "t3code:voice-live-preview:v1";

/** Default on; users can disable live words in Settings → Voice. */
export function useLiveVoicePreviewPreference() {
  return useLocalStorage(VOICE_LIVE_PREVIEW_STORAGE_KEY, true, Schema.Boolean);
}

export function usePrefersReducedMotion(): boolean {
  return useMediaQuery("(prefers-reduced-motion: reduce)");
}

/** True only when the user kept live words enabled and reduced motion is off. */
export function useLiveVoicePreviewEnabled(): boolean {
  const [preference] = useLiveVoicePreviewPreference();
  const prefersReducedMotion = usePrefersReducedMotion();
  return preference && !prefersReducedMotion;
}

type WordToken = {
  readonly word: string;
  readonly space: string;
  readonly kind: "committed" | "tentative";
};

export type VoicePreviewBoundary = {
  readonly before: string;
  readonly after: string;
  readonly typedAfterPreview: boolean;
  readonly usePreviewDirection: boolean;
  readonly locale?: string | undefined;
};

// Keep trailing spaces separate from each word so appending a word updates space in place without re-animating.
const WORD_TOKEN_RE =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)(\s*)/gu;

function tokenizeVoicePreview(preview: SpeechStreamText | null): {
  readonly trimmed: string;
  readonly tokens: ReadonlyArray<WordToken>;
} {
  if (!preview) return { trimmed: "", tokens: [] };
  const combined = `${preview.committed}${preview.tentative}`;
  const trimmedStart = combined.length - combined.trimStart().length;
  const trimmed = combined.slice(trimmedStart).trimEnd();
  if (trimmed.length === 0) return { trimmed: "", tokens: [] };

  const committedEnd = Math.max(
    0,
    Math.min(trimmed.length, preview.committed.length - trimmedStart),
  );
  const tokens: WordToken[] = [];
  for (const match of trimmed.matchAll(WORD_TOKEN_RE)) {
    const word = match[1]!;
    const space = match[2] ?? "";
    const start = match.index;
    const wordEnd = start + word.length;
    if (start < committedEnd && committedEnd < wordEnd) {
      const split = committedEnd - start;
      tokens.push({ word: word.slice(0, split), space: "", kind: "committed" });
      tokens.push({ word: word.slice(split), space, kind: "tentative" });
    } else {
      tokens.push({ word, space, kind: wordEnd <= committedEnd ? "committed" : "tentative" });
    }
  }
  return { trimmed, tokens };
}

function previewBoundarySpaces(
  trimmed: string,
  { before, after, locale, typedAfterPreview }: VoicePreviewBoundary,
): { readonly leading: string; readonly trailing: string } {
  if (before.length === 0 && after.length === 0) return { leading: "", trailing: "" };
  const snapshot = {
    ownerKey: "voice-live-preview",
    typedAfterPreview,
    text: `${before}${after}`,
    selection: { start: before.length, end: before.length },
  };
  const committed = resolveTranscriptCommit(snapshot, snapshot, trimmed, locale ?? "auto");
  if (committed.kind !== "commit") return { leading: "", trailing: "" };
  const inserted = committed.text.slice(before.length, committed.text.length - after.length);
  return {
    leading: inserted.startsWith(" ") ? " " : "",
    trailing: inserted.endsWith(" ") ? " " : "",
  };
}

interface RenderedWordNode {
  word: string;
  space: string;
  kind: "committed" | "tentative";
  el: HTMLSpanElement;
}

/**
 * Reconciles live streaming dictation words inside one persistent DOM node so each
 * streamed update only touches changed suffix spans with zero React re-renders.
 */
export class VoicePreviewDomController {
  readonly element: HTMLSpanElement;
  private readonly leadingSpaceNode: Text;
  readonly caretNode: HTMLSpanElement;
  private readonly trailingSpaceNode: Text;
  private rendered: RenderedWordNode[] = [];

  constructor(ownerDocument: Document) {
    this.element = ownerDocument.createElement("span");
    this.element.className = "composer-voice-live-preview";
    this.element.contentEditable = "false";
    this.element.setAttribute("aria-hidden", "true");
    this.element.setAttribute("data-composer-voice-live-preview", "");
    this.leadingSpaceNode = ownerDocument.createTextNode("");
    this.caretNode = ownerDocument.createElement("span");
    this.caretNode.className = "composer-voice-live-caret";
    this.trailingSpaceNode = ownerDocument.createTextNode("");
    this.element.append(this.leadingSpaceNode, this.caretNode, this.trailingSpaceNode);
  }

  update(
    preview: SpeechStreamText | null,
    boundary: VoicePreviewBoundary,
    animate: boolean,
  ): boolean {
    const { trimmed, tokens: nextTokens } = tokenizeVoicePreview(preview);
    if (nextTokens.length === 0) {
      this.clear();
      return false;
    }

    const { leading, trailing } = previewBoundarySpaces(trimmed, boundary);
    const direction = boundary.usePreviewDirection ? textDirection(trimmed) : undefined;
    if (this.element.dataset.voiceDirection !== direction) {
      if (direction) this.element.dataset.voiceDirection = direction;
      else delete this.element.dataset.voiceDirection;
    }
    if (this.leadingSpaceNode.data !== leading) this.leadingSpaceNode.data = leading;
    if (this.trailingSpaceNode.data !== trailing) this.trailingSpaceNode.data = trailing;

    // Streaming corrections can rewrite an earlier word. Keep the visible slots in
    // place so a correction or promotion doesn't replay the fade on the whole suffix.
    const retained = Math.min(this.rendered.length, nextTokens.length);
    for (let index = 0; index < retained; index++) {
      const existing = this.rendered[index]!;
      const next = nextTokens[index]!;
      if (existing.word !== next.word || existing.space !== next.space) {
        existing.word = next.word;
        existing.space = next.space;
        existing.el.textContent = next.word + next.space;
      }
      if (existing.kind !== next.kind) {
        existing.kind = next.kind;
        existing.el.dataset.voiceWord = next.kind;
      }
    }

    while (this.rendered.length > retained) {
      this.rendered.pop()!.el.remove();
    }

    if (nextTokens.length > retained) {
      const ownerDocument = this.element.ownerDocument;
      const fragment = ownerDocument.createDocumentFragment();
      for (let index = retained; index < nextTokens.length; index++) {
        const token = nextTokens[index]!;
        const span = ownerDocument.createElement("span");
        span.className = "composer-voice-live-word";
        span.dataset.voiceWord = token.kind;
        if (animate) span.dataset.voiceAnimate = "true";
        span.textContent = token.word + token.space;
        fragment.appendChild(span);
        this.rendered.push({ ...token, el: span });
      }
      this.element.insertBefore(fragment, this.caretNode);
    }

    return true;
  }

  clear(): void {
    if (this.leadingSpaceNode.data.length > 0) this.leadingSpaceNode.data = "";
    if (this.trailingSpaceNode.data.length > 0) this.trailingSpaceNode.data = "";
    while (this.rendered.length > 0) {
      this.rendered.pop()!.el.remove();
    }
  }
}
