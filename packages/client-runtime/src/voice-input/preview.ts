import type { SpeechStreamText } from "@t3tools/contracts/speech";
import {
  resolveTranscriptCommit,
  TRANSCRIPT_WORD_PATTERN,
  type VoiceDraftSnapshot,
} from "./controller.ts";

type WordToken = {
  readonly word: string;
  readonly space: string;
  readonly kind: "committed" | "tentative";
};

type VoicePreviewBoundary = {
  readonly separator?: string | undefined;
  readonly before: string;
  readonly after: string;
  readonly typedAfterPreview: boolean;
  readonly appended?: boolean | undefined;
  readonly appendBoundary?: VoiceDraftSnapshot["appendBoundary"];
  readonly locale?: string | undefined;
};

// Keep trailing spaces separate from each word so appending a word updates space in place without re-animating.
function tokenizeVoicePreview(preview: SpeechStreamText): {
  readonly trimmed: string;
  readonly tokens: ReadonlyArray<WordToken>;
} {
  const combined = `${preview.committed}${preview.tentative}`;
  const trimmedStart = combined.length - combined.trimStart().length;
  const trimmed = combined.slice(trimmedStart).trimEnd();
  if (trimmed.length === 0) return { trimmed: "", tokens: [] };

  const committedEnd = Math.max(
    0,
    Math.min(trimmed.length, preview.committed.length - trimmedStart),
  );
  const tokens: WordToken[] = [];
  for (const match of trimmed.matchAll(TRANSCRIPT_WORD_PATTERN)) {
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
  { before, after, locale, typedAfterPreview, appended, appendBoundary }: VoicePreviewBoundary,
): { readonly leading: string; readonly trailing: string } {
  if (before.length === 0 && after.length === 0) return { leading: "", trailing: "" };
  const snapshot = {
    ownerKey: "voice-live-preview",
    typedAfterPreview,
    appended: !!appended,
    appendBoundary,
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

export function resolveVoicePreview(
  preview: SpeechStreamText | null,
  boundary: VoicePreviewBoundary,
) {
  if (!preview) return { text: "", words: [] };
  const { trimmed, tokens } = tokenizeVoicePreview(preview);
  const { leading, trailing } = previewBoundarySpaces(trimmed, boundary);
  const prefix = boundary.separator ?? leading;
  let pos = prefix.length;
  const words = tokens.map(({ word, space, kind }) => {
    const from = pos;
    pos += word.length + space.length;
    return { from, to: pos, kind };
  });
  return { text: prefix + trimmed + trailing, words };
}
