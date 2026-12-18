import type { SpeechStreamText } from "@t3tools/contracts";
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

type VoicePreviewWordToken = {
  readonly word: string;
  readonly space: string;
  readonly kind: "committed" | "tentative";
};

export type VoicePreviewBoundary = {
  readonly leadingSpace: boolean;
  readonly trailingSpace: boolean;
};

// Matches one CJK character or one non-whitespace word run separately from its trailing spaces
// so adding a following word appends a space in place without re-animating the previous word.
const WORD_TOKEN_RE =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)(\s*)/gu;

const CLOSING_PUNCTUATION_RE = /^[\s.,!?;:)\]}"'’”»›。、！？，；：]/u;
const SPACELESS_START_RE =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const SPACELESS_END_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]$/u;

const BURST_STAGGER_MS = 28;
const MAX_BURST_STAGGER_MS = 112;

function tokenizeVoicePreview(
  preview: SpeechStreamText | null,
): ReadonlyArray<VoicePreviewWordToken> {
  if (!preview) return [];
  const rawCommitted = preview.committed;
  const rawTentative = preview.tentative;
  const committed = rawCommitted.trimStart();
  const tentative = committed.length > 0 ? rawTentative.trimEnd() : rawTentative.trim();

  if (committed.length === 0 && tentative.length === 0) return [];

  const tokens: VoicePreviewWordToken[] = [];
  const committedPart = tentative.length > 0 ? committed : committed.trimEnd();
  const needsJoinSpace =
    committedPart.length > 0 &&
    tentative.length > 0 &&
    !/\s$/.test(committedPart) &&
    !CLOSING_PUNCTUATION_RE.test(tentative) &&
    !(SPACELESS_END_RE.test(committedPart) && SPACELESS_START_RE.test(tentative));

  if (committedPart.length > 0) {
    const joined = needsJoinSpace ? `${committedPart} ` : committedPart;
    for (const match of joined.matchAll(WORD_TOKEN_RE)) {
      tokens.push({ word: match[1]!, space: match[2] ?? "", kind: "committed" });
    }
  }
  if (tentative.length > 0) {
    const part = needsJoinSpace ? tentative.trimStart() : tentative;
    for (const match of part.matchAll(WORD_TOKEN_RE)) {
      tokens.push({ word: match[1]!, space: match[2] ?? "", kind: "tentative" });
    }
  }
  return tokens;
}

function previewNeedsLeadingSpace(
  tokens: ReadonlyArray<VoicePreviewWordToken>,
  boundary: VoicePreviewBoundary,
): boolean {
  if (!boundary.leadingSpace || tokens.length === 0) return false;
  const first = tokens[0]!.word;
  return !CLOSING_PUNCTUATION_RE.test(first) && !SPACELESS_START_RE.test(first);
}

function previewNeedsTrailingSpace(
  tokens: ReadonlyArray<VoicePreviewWordToken>,
  boundary: VoicePreviewBoundary,
): boolean {
  if (!boundary.trailingSpace || tokens.length === 0) return false;
  const last = tokens.at(-1)!.word;
  return last.length > 0 && !SPACELESS_END_RE.test(last);
}

interface RenderedWordNode {
  word: string;
  space: string;
  kind: "committed" | "tentative";
  el: HTMLSpanElement;
}

/**
 * Reconciles live streaming dictation words directly inside one persistent DOM node so each
 * streamed update touches only changed suffix spans with zero React re-renders.
 */
export class VoicePreviewDomController {
  readonly element: HTMLSpanElement;
  private readonly leadingSpaceNode: Text;
  private readonly trailingSpaceNode: Text;
  private rendered: RenderedWordNode[] = [];

  constructor(ownerDocument: Document) {
    this.element = ownerDocument.createElement("span");
    this.element.className = "composer-voice-live-preview";
    this.element.contentEditable = "false";
    this.element.setAttribute("aria-hidden", "true");
    this.element.setAttribute("data-composer-voice-live-preview", "");
    this.leadingSpaceNode = ownerDocument.createTextNode("");
    this.trailingSpaceNode = ownerDocument.createTextNode("");
    this.element.append(this.leadingSpaceNode, this.trailingSpaceNode);
  }

  update(
    preview: SpeechStreamText | null,
    boundary: VoicePreviewBoundary,
    animate: boolean,
  ): boolean {
    const nextTokens = tokenizeVoicePreview(preview);
    if (nextTokens.length === 0) {
      this.clear();
      return false;
    }

    const nextLeading = previewNeedsLeadingSpace(nextTokens, boundary) ? " " : "";
    if (this.leadingSpaceNode.data !== nextLeading) {
      this.leadingSpaceNode.data = nextLeading;
    }
    const nextTrailing = previewNeedsTrailingSpace(nextTokens, boundary) ? " " : "";
    if (this.trailingSpaceNode.data !== nextTrailing) {
      this.trailingSpaceNode.data = nextTrailing;
    }

    let prefix = 0;
    const minLen = Math.min(this.rendered.length, nextTokens.length);
    while (prefix < minLen && this.rendered[prefix]!.word === nextTokens[prefix]!.word) {
      const existing = this.rendered[prefix]!;
      const next = nextTokens[prefix]!;
      if (existing.space !== next.space) {
        existing.space = next.space;
        existing.el.textContent = `${next.word}${next.space}`;
      }
      if (existing.kind !== next.kind) {
        existing.kind = next.kind;
        existing.el.dataset.voiceWord = next.kind;
      }
      prefix += 1;
    }

    while (this.rendered.length > prefix) {
      this.rendered.pop()!.el.remove();
    }

    const addedCount = nextTokens.length - prefix;
    if (addedCount > 0) {
      const ownerDocument = this.element.ownerDocument;
      const fragment = ownerDocument.createDocumentFragment();
      for (let index = prefix; index < nextTokens.length; index += 1) {
        const token = nextTokens[index]!;
        const span = ownerDocument.createElement("span");
        span.className = "composer-voice-live-word";
        span.dataset.voiceWord = token.kind;
        if (animate) {
          span.dataset.voiceAnimate = "true";
          if (addedCount > 1) {
            const delay = Math.min((index - prefix) * BURST_STAGGER_MS, MAX_BURST_STAGGER_MS);
            if (delay > 0) span.style.animationDelay = `${delay}ms`;
          }
        }
        span.textContent = `${token.word}${token.space}`;
        fragment.appendChild(span);
        this.rendered.push({
          word: token.word,
          space: token.space,
          kind: token.kind,
          el: span,
        });
      }
      this.element.insertBefore(fragment, this.trailingSpaceNode);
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
