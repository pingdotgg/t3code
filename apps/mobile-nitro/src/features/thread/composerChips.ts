import {
  collectComposerModelMentions,
  type ComposerModelMentionOccurrence,
} from "@t3tools/client-runtime/composer-model-mentions";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { threadGroupCountLabel } from "@t3tools/client-runtime/user-message";
import type { ComposerContextRecord, ThreadGroup } from "@t3tools/contracts";
import {
  assistantCitationLabel,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  threadGroupReferenceRuns,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerMathRanges,
  type ComposerInlineToken,
} from "@t3tools/shared/composerInlineTokens";
import { imageMimeType } from "@t3tools/shared/image";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import {
  flattenThemeColor,
  isDarkThemeColor,
  themeAccentWithContrast,
} from "@t3tools/shared/mobileTheme";
import { fileDisplayName } from "@t3tools/shared/path";
import { videoMimeType } from "@t3tools/shared/video";
import { msg } from "gt-i18n";

import { currentFormattingLocale, m as mNow, type MessageResolver } from "../../i18n/messages.ts";

import type { ComposerChip } from "../../ui/ComposerEditor.tsx";
import { chipIcons, fileIconAssets } from "../../ui/icons/chipIcons.ts";
import type { Theme } from "../../ui/theme.ts";

/**
 * apps/mobile's composer chip presentations (lib/composerChipPresentation.ts), the sRGB form of
 * web's OKLCH set. `icon` names its chip glyph (apps/mobile/assets/context-chip-icons), or null
 * for the file's own icon; `symbol` is the SF Symbol drawn where the asset is not bundled (dev).
 */
interface Look {
  readonly accent: string;
  readonly symbol: string;
  readonly icon: string | null;
}

const PRESENTATIONS = {
  // Attachments take the text's color: their tiles show them, the words only name them.
  image: { accent: "", symbol: "photo", icon: "image" },
  video: { accent: "", symbol: "film", icon: "film" },
  file: { accent: "", symbol: "doc", icon: null },
  mention: { accent: "#0096af", symbol: "doc", icon: null },
  terminal: { accent: "#009f6e", symbol: "terminal", icon: "terminal" },
  element: { accent: "#b87501", symbol: "cursorarrow.click", icon: "mouse-pointer-click" },
  "preview-annotation": {
    accent: "#b87501",
    symbol: "cursorarrow.click",
    icon: "mouse-pointer-click",
  },
  "review-comment": { accent: "#8a70dd", symbol: "text.bubble", icon: "message-circle" },
  citation: { accent: "#8a70dd", symbol: "text.bubble", icon: "message-circle" },
  "pull-request": {
    accent: "#7079e4",
    symbol: "arrow.triangle.pull",
    icon: "git-pull-request-arrow",
  },
  skill: { accent: "#b261be", symbol: "cube", icon: "skill" },
  thread: { accent: "#009c96", symbol: "bubble.left.and.bubble.right", icon: "messages-square" },
  environment: { accent: "#3f9a4f", symbol: "server.rack", icon: "server" },
  secret: { accent: "#009f6e", symbol: "lock", icon: "lock" },
  response: { accent: "#7f8793", symbol: "", icon: null },
} as const satisfies Record<string, Look>;

const PULL_REQUEST_PRESENTATIONS = {
  open: { accent: "#009f6e", symbol: "arrow.triangle.pull", icon: "git-pull-request-arrow" },
  draft: { accent: "#7f8793", symbol: "arrow.triangle.pull", icon: "git-pull-request-draft" },
  merged: { accent: "#8a70dd", symbol: "arrow.triangle.merge", icon: "git-merge" },
  closed: { accent: "#d55665", symbol: "xmark.circle", icon: "git-pull-request-closed" },
} as const satisfies Record<string, Look>;

const UNAVAILABLE: Look = { accent: "", symbol: "circle.dashed", icon: "circle-dashed" };

/** A record of a kind this client knows; newer servers' kinds carry an opaque `payload`. */
type KnownRecord = Exclude<ComposerContextRecord, { readonly payload: unknown }>;

function knownRecord(record: ComposerContextRecord | undefined): KnownRecord | undefined {
  return record === undefined || "payload" in record ? undefined : record;
}

function presentation(kind: string, record: KnownRecord | undefined) {
  if (record === undefined) return UNAVAILABLE;
  if (record.kind === "file" && videoMimeType(record) !== null) return PRESENTATIONS.video;
  if (record.kind === "file" && imageMimeType(record) !== null) return PRESENTATIONS.image;
  if (record.kind === "review-comment" && record.sectionId.startsWith("pull-request:")) {
    const pullRequest = record.pullRequest;
    const state =
      pullRequest?.state === "open" && pullRequest.isDraft ? "draft" : (pullRequest?.state ?? "");
    if (Object.hasOwn(PULL_REQUEST_PRESENTATIONS, state)) {
      return PULL_REQUEST_PRESENTATIONS[state as keyof typeof PULL_REQUEST_PRESENTATIONS];
    }
    return PRESENTATIONS["pull-request"];
  }
  return Object.hasOwn(PRESENTATIONS, kind)
    ? PRESENTATIONS[kind as keyof typeof PRESENTATIONS]
    : UNAVAILABLE;
}

const readableAccents = new WeakMap<Theme, Map<string, string>>();

/** apps/mobile's contextChipAccent: the accent at a readable contrast on the composer's surfaces. */
function chipColor(theme: Theme, accent: string): string {
  // Android's Color.parseColor throws on an empty string, so "no accent" is the text's own color.
  if (accent === "") return theme.foreground;
  let cache = readableAccents.get(theme);
  if (cache === undefined) {
    cache = new Map();
    readableAccents.set(theme, cache);
  }
  let color = cache.get(accent);
  if (color === undefined) {
    const v = theme.variables;
    const darkText = isDarkThemeColor(v["--color-foreground"]);
    const surfaces = (
      [
        ["--color-user-bubble", "--color-user-bubble-foreground"],
        ["--color-thread-canvas", "--color-md-body"],
        ["--color-composer-surface", "--color-foreground"],
      ] as const
    )
      .filter(([, text]) => isDarkThemeColor(v[text]) === darkText)
      .map(([surface]) => flattenThemeColor(v[surface], v["--color-screen"]));
    color = themeAccentWithContrast(accent, surfaces, 5);
    cache.set(accent, color);
  }
  return color;
}

function sizeDetail(
  record: KnownRecord | undefined,
  resolve: MessageResolver,
  locale: string,
): string {
  return record !== undefined && (record.kind === "file" || record.kind === "image")
    ? formatAttachmentSize(record.sizeBytes, resolve, locale)
    : "";
}

export interface ComposerChipInputs {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  /** The provider's user-invocable skills by name, to their display label. */
  readonly skillLabels: ReadonlyMap<string, string>;
  /** `model:` mention sources the composer can run, to their label. */
  readonly modelLabels: ReadonlyMap<string, string>;
  readonly theme: Theme;
  /** The previous result's inline tokens, so a chip keeps while backspace removes its space. */
  readonly previous: ReadonlyArray<ComposerInlineToken>;
  /** The previous result's model mentions, kept the same way. */
  readonly previousModels: ReadonlyArray<ComposerModelMentionOccurrence>;
  /** The group of each thread record, by context id; adjacent threads of one group share a chip. */
  readonly threadGroups?: ReadonlyMap<string, ThreadGroup>;
  readonly resolve?: MessageResolver;
  readonly locale?: string;
}

/**
 * apps/mobile's composerContextEditorTokens as native chips: file mentions and `$skill`s, context
 * references to the draft's records, `model:` mentions and assistant quotes. Formulas stay text.
 */
export function composerChips(input: ComposerChipInputs): {
  readonly chips: ReadonlyArray<ComposerChip>;
  readonly inlineTokens: ReadonlyArray<ComposerInlineToken>;
  readonly models: ReadonlyArray<ComposerModelMentionOccurrence>;
} {
  const { text, theme } = input;
  // Parsing for formulas costs a Markdown pass; only `$` can open one.
  const findMath = text.includes("$") ? markdownMathRanges : undefined;
  const references = collectComposerContextReferences(text);
  const inlineTokens = collectComposerInlineTokens(text, {
    preserveTrailingFrom: input.previous,
    // The formula scan needs the references too; hand them over instead of a second parse.
    ...(findMath ? { findMath, contextReferences: references } : {}),
  });
  const threadGroups = input.threadGroups;
  const groupRuns =
    threadGroups && threadGroups.size > 1
      ? threadGroupReferenceRuns(text, (id) => threadGroups.get(id))
      : [];
  const citations = collectAssistantCitations(text);
  const secrets = pastedSecretReferenceFiles(text).map((secret) => ({
    ...secret,
    source: text.slice(secret.start, secret.end),
  }));
  const overlaps = (
    range: { readonly start: number; readonly end: number },
    others: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  ) => others.some((other) => range.start < other.end && range.end > other.start);
  const inline = inlineTokens.filter(
    (token) =>
      // `$HOME` and other `$name` text that is not one of the provider's skills stays prose.
      (token.type !== "skill" || input.skillLabels.has(token.value)) &&
      !overlaps(token, references) &&
      !overlaps(token, citations) &&
      !overlaps(token, secrets),
  );
  const taken = [
    ...inline,
    ...references,
    ...citations,
    ...secrets,
    ...(findMath ? composerMathRanges(text, findMath) : []),
  ];
  // Like `$skill`, a typed model waits for whitespace so `gpt-6` cannot chip on the way to `gpt-6.1`,
  // and a chip already shown stays one when backspace removes the space after it.
  const models = collectComposerModelMentions(text).filter(
    (mention) =>
      input.modelLabels.has(mention.source) &&
      (/\s/u.test(text[mention.end] ?? "") ||
        input.previousModels.some(
          (token) => token.start === mention.start && token.source === mention.source,
        )) &&
      !overlaps(mention, taken),
  );
  const chip = (
    range: { readonly source: string; readonly start: number; readonly end: number },
    label: string,
    look: Look,
    detail = "",
    path = "",
  ): ComposerChip => ({
    source: range.source,
    start: range.start,
    end: range.end,
    label,
    detail,
    systemImage: look.symbol,
    // Like apps/mobile, chip glyphs take the chip's color and file icons keep their own.
    iconAsset:
      look.icon === null
        ? path === ""
          ? ""
          : (fileIconAssets[resolveMarkdownFileIcon(path)] ?? "")
        : (chipIcons[look.icon]?.asset ?? ""),
    tintsIcon: look.icon !== null,
    color: chipColor(theme, look.accent),
  });
  const resolve = input.resolve ?? mNow;
  const locale = input.locale ?? currentFormattingLocale();
  const chips: ComposerChip[] = [
    ...inline.map((token) =>
      token.type === "skill"
        ? chip(token, input.skillLabels.get(token.value) ?? token.value, PRESENTATIONS.skill)
        : chip(token, fileDisplayName(token.value), PRESENTATIONS.mention, "", token.value),
    ),
    // One chip for a run of threads from one group; its source keeps every reference.
    ...groupRuns.map((run) =>
      chip(
        { source: text.slice(run.start, run.end), start: run.start, end: run.end },
        run.group.name,
        PRESENTATIONS.thread,
        threadGroupCountLabel(run.contextIds.length, resolve),
      ),
    ),
    ...references
      .filter(
        (reference) =>
          !groupRuns.some((run) => run.start <= reference.start && reference.end <= run.end),
      )
      .map((reference) => {
        const record = input.records.find((entry) => entry.contextId === reference.contextId);
        const known = knownRecord(record);
        return chip(
          reference,
          record === undefined
            ? resolve(
                msg({
                  context: "composer chip whose attached context is missing",
                })`${{ label: reference.label }} · unavailable`,
              )
            : reference.label,
          presentation(reference.kind, known),
          sizeDetail(known, resolve, locale),
          known !== undefined && "path" in known && typeof known.path === "string"
            ? known.path
            : known !== undefined && "name" in known && typeof known.name === "string"
              ? known.name
              : "",
        );
      }),
    ...models.map((mention) =>
      chip(mention, input.modelLabels.get(mention.source) ?? mention.model, {
        accent: "",
        symbol: "cpu",
        icon: "bot",
      }),
    ),
    ...citations.map((citation) =>
      chip(citation, assistantCitationLabel(citation.citation), PRESENTATIONS.citation),
    ),
    ...secrets.map((secret) => chip(secret, secret.name, PRESENTATIONS.secret)),
  ].sort((left, right) => left.start - right.start);
  return { chips, inlineTokens, models };
}
