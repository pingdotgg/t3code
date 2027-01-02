import {
  resolveCodexArtifactTemplate,
  type CodexArtifactTemplate,
} from "@t3tools/shared/codexArtifactTemplates";
import { codexArtifactTemplatePresentationLabel } from "@t3tools/shared/codexArtifactTemplatesCopy";
import { resolveCodexFileCitationLink } from "@t3tools/shared/codexFileCitations";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  createElement,
  FileSpreadsheet,
  FileText,
  Globe,
  Image,
  Mail,
  MessageSquare,
  Presentation,
  type IconNode,
} from "lucide";

import { buttonClass } from "../../ui/Button.ts";

/** apps/web wordsHast's CODEX_DIRECTIVES: the remark directives Words reads in chat markdown. */
export const CODEX_DIRECTIVES = ["codex-file-citation", "codex-followup", "artifact-template"];

/** Markdown that may hold one, as apps/web markdownText's check. */
export const CODEX_DIRECTIVE_CANDIDATE = /:codex-file-citation|:codex-followup|::artifact-template/;

export const ArtifactTemplate = Schema.Struct({
  artifactKind: Schema.Literals([
    "document",
    "presentation",
    "spreadsheet",
    "site",
    "google-docs",
    "google-slides",
    "google-sheets",
    "image",
    "email",
    "slack",
  ]),
  displayName: Schema.String,
  galleryKind: Schema.optionalKey(Schema.Literals(["imagegen", "product-design"])),
  skillDirectory: Schema.String,
  skillName: Schema.String,
});
export type ArtifactTemplate = typeof ArtifactTemplate.Type;

const decodeEntities = (value: string) =>
  value.replace(/&(quot|amp|lt|gt|#39|#x27);/g, (_, entity: string) =>
    entity === "quot"
      ? '"'
      : entity === "amp"
        ? "&"
        : entity === "lt"
          ? "<"
          : entity === "gt"
            ? ">"
            : "'",
  );

const escapeText = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const escapeAttribute = (value: string) => escapeText(value).replaceAll('"', "&quot;");

function directiveAttributes(written: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeEntities(written));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

// Words writes a directive's attributes in this order, and nothing else on its element.
const DIRECTIVE =
  /<(span|div) data-directive="([a-z-]+)" data-attributes="([^"]*)" data-sourcepos="(\d+)-(\d+)">/g;

/** Where the element opened at `from` closes, past the elements of its kind nested in it. */
function closingTag(html: string, tag: string, from: number): { start: number; end: number } {
  const tags = new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, "g");
  tags.lastIndex = from;
  let depth = 1;
  for (let match = tags.exec(html); match !== null; match = tags.exec(html)) {
    depth += match[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return { start: match.index, end: match.index + match[0].length };
  }
  return { start: html.length, end: html.length };
}

const textContent = (html: string) => decodeEntities(html.replace(/<[^>]*>/g, ""));

/**
 * apps/web wordsHast codexDirective on Words' HTML: a citation becomes its link, a follow-up its
 * label, a template a block for `drawArtifactTemplates`; a malformed one stays as written. Only
 * what Words generated counts: its range holds the directive and no raw HTML claims it too.
 */
export function codexDirectivesHtml(
  html: string,
  source: string,
  offsetOf: (byte: number) => number,
): string {
  const found = [...html.matchAll(DIRECTIVE)];
  const claims = new Map<string, number>();
  for (const match of found) {
    const range = `${match[4]}-${match[5]}`;
    claims.set(range, (claims.get(range) ?? 0) + 1);
  }
  // Whether the HTML before an offset left an `<a>` open, read forward as directives are.
  const links = /<a\b[^>]*>|<\/a>/g;
  let openLinks = 0;
  let pendingLink = links.exec(html);
  const insideLink = (at: number) => {
    while (pendingLink !== null && pendingLink.index < at) {
      openLinks += pendingLink[0].startsWith("</") ? -1 : 1;
      pendingLink = links.exec(html);
    }
    return openLinks > 0;
  };
  let next = 0;
  // Draws html[from, to) in one pass; a directive nested in another's label draws first, so its
  // parent reads the label it shows.
  const draw = (from: number, to: number): string => {
    const chunks: Array<string> = [];
    let cursor = from;
    while (next < found.length && (found[next]?.index ?? to) < to) {
      const match = found[next++];
      if (match === undefined) break;
      const [open, tag = "span", name = "", written = "", startByte = "0", endByte = "0"] = match;
      const start = offsetOf(Number(startByte));
      const writtenSource = source.slice(start, offsetOf(Number(endByte)));
      if (
        claims.get(`${startByte}-${endByte}`) !== 1 ||
        !writtenSource.startsWith(tag === "div" ? `::${name}` : `:${name}`)
      ) {
        continue;
      }
      const at = match.index;
      const inLink = insideLink(at);
      const close = closingTag(html, tag, at + open.length);
      chunks.push(html.slice(cursor, at));
      const label = draw(at + open.length, close.start);
      const attributes = directiveAttributes(written);
      const asText =
        tag === "div" ? `<p>${escapeText(writtenSource)}</p>` : escapeText(writtenSource);
      let replacement = asText;
      if (name === "codex-file-citation") {
        const citation = resolveCodexFileCitationLink(attributes);
        if (citation !== null && !inLink) {
          replacement = `<a href="${escapeAttribute(citation.href)}">${escapeText(citation.label)}</a>`;
        }
      } else if (name === "codex-followup") {
        if (attributes.prompt?.trim() && textContent(label).trim()) {
          replacement = `<span>${label}</span>`;
        }
      } else {
        const template = resolveCodexArtifactTemplate(attributes);
        if (template !== null) {
          replacement = `<div data-codex-artifact-template="true" data-artifact-kind="${escapeAttribute(template.artifactKind)}" data-display-name="${escapeAttribute(template.displayName)}"${template.galleryKind === undefined ? "" : ` data-gallery-kind="${escapeAttribute(template.galleryKind)}"`} data-skill-directory="${escapeAttribute(template.skillDirectory)}" data-skill-name="${escapeAttribute(template.skillName)}"></div>`;
        }
      }
      chunks.push(replacement);
      cursor = close.end;
    }
    chunks.push(html.slice(cursor, to));
    return chunks.join("");
  };
  return draw(0, html.length);
}

const TEMPLATE_ICONS = {
  document: FileText,
  presentation: Presentation,
  spreadsheet: FileSpreadsheet,
  site: Globe,
  "google-docs": FileText,
  "google-slides": Presentation,
  "google-sheets": FileSpreadsheet,
  image: Image,
  email: Mail,
  slack: MessageSquare,
} satisfies Record<CodexArtifactTemplate["artifactKind"], IconNode>;

const templates = new WeakMap<Element, CodexArtifactTemplate>();

/** The template a pressed "Use template" button stands for. */
export const artifactTemplateOf = (target: EventTarget | null): CodexArtifactTemplate | null => {
  const button = target instanceof Element ? target.closest("[data-artifact-template-use]") : null;
  return button === null ? null : (templates.get(button) ?? null);
};

/**
 * apps/web CodexArtifactTemplateCard: the template's kind, name and kind label, with "Use template"
 * when the thread can take the prompt.
 */
const templateOfBlock = ({ dataset }: HTMLElement) =>
  resolveCodexArtifactTemplate({
    artifact_kind: dataset.artifactKind,
    display_name: dataset.displayName,
    gallery_kind: dataset.galleryKind,
    skill_directory: dataset.skillDirectory,
    skill_name: dataset.skillName,
  });

/** An undrawn template block as the text its card shows, as apps/web's copy of it. */
export function artifactTemplateBlockText(block: HTMLElement, resolve: M): string {
  const template = templateOfBlock(block);
  return template === null
    ? ""
    : `${template.displayName} (${codexArtifactTemplatePresentationLabel(template.artifactKind, resolve)})`;
}

export function drawArtifactTemplates(root: ParentNode, resolve: M, usable: boolean) {
  for (const block of root.querySelectorAll<HTMLElement>("div[data-codex-artifact-template]")) {
    const template = templateOfBlock(block);
    if (template === null) {
      block.remove();
      continue;
    }
    const label = codexArtifactTemplatePresentationLabel(template.artifactKind, resolve);
    const card = document.createElement("div");
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", resolve(msg`${{ name: template.displayName }} template`));
    const dir = textDirection(template.displayName);
    if (dir !== undefined) card.dir = dir;
    card.dataset.chatMarkdownArtifactTemplate = "";
    card.dataset.artifactKind = template.artifactKind;
    card.dataset.markdownCopy = `${template.displayName} (${label})\n\n`;
    card.dataset.skillName = template.skillName;
    card.className =
      "my-[0.65rem] flex w-full min-w-0 items-center gap-3 rounded-xl border border-border/70 bg-card/60 px-3 py-2.5 text-foreground shadow-xs";
    const body = document.createElement("div");
    body.className = "flex min-w-0 flex-1 items-center gap-3";
    const iconBox = document.createElement("span");
    iconBox.className =
      "flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background text-muted-foreground shadow-xs";
    iconBox.append(
      createElement(TEMPLATE_ICONS[template.artifactKind], {
        "aria-hidden": "true",
        class: "size-5",
      }),
    );
    const text = document.createElement("div");
    text.className = "min-w-0";
    const name = document.createElement("div");
    name.className = "truncate text-sm font-medium text-foreground";
    name.textContent = template.displayName;
    const kind = document.createElement("div");
    kind.className = "text-xs text-muted-foreground";
    kind.textContent = label;
    text.append(name, kind);
    body.append(iconBox, text);
    card.append(body);
    if (usable) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.threadFindIgnore = "";
      button.dataset.artifactTemplateUse = "";
      button.className = `${buttonClass({ variant: "outline", size: "sm" })} shrink-0`;
      button.textContent = resolve(msg("Use template"));
      templates.set(button, template);
      card.append(button);
    }
    block.replaceWith(card);
  }
}
