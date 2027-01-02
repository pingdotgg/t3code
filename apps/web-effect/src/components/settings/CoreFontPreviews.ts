import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Html from "effect/ui/html/Html";
import { preloadPatchFile } from "@pierre/diffs/ssr";
import { TERMINAL_PALETTES } from "@t3tools/shared/terminalOutput";
import type { GhosttyColor, GhosttyTheme } from "@t3tools/terminal-ghostty/core";
import { GhosttyTerminalSurface } from "@t3tools/terminal-ghostty/surface";
import { Box } from "lucide";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { resolveSyntaxThemeName, themeSyntaxChanges } from "../../lib/syntaxTheme.ts";
import { fileTypeIconStyle, LucideIcon, Skeleton } from "../../ui/index.ts";
import { makeTerminalHost } from "../terminal/terminalHost.ts";

// apps/web's SettingsFontPreviews: a prompt, a diff and a terminal transcript drawn in the fonts
// the typography rows choose, so a change shows before the user leaves the page.

const CHIP =
  "inline-flex max-w-full items-center gap-[0.2em] align-baseline font-medium leading-[normal] [&_svg]:block [&_svg]:size-[1em] [&_svg]:shrink-0 [&_svg]:self-center";

const SkillChip = <M>(h: Html.H<M>, name: string) =>
  h.span
    .class(CHIP, "text-[var(--context-chip-skill,#bf6ecc)]")
    .children(LucideIcon(h, Box), h.span.class("whitespace-nowrap").children(name));

const FileChip = <M>(h: Html.H<M>, path: string) => {
  const name = path.split("/").pop() ?? path;
  const icon = fileTypeIconStyle(path, 16);
  return h.span
    .class(CHIP, "text-[var(--context-chip-mention,#0d9ab4)]")
    .attr("title", path)
    .children(
      icon
        ? h.span.attr("aria-hidden", "true").class("inline-block shrink-0").attr("style", icon)
        : null,
      h.span.class("whitespace-nowrap").children(name),
    );
};

// A sample prompt, as in apps/web: it stays English in every locale, like the code and terminal samples.
const PROMPT_PREVIEW_TEXT =
  "Use $frontend-design to fix the flaky test in " +
  "[surface.test.ts](apps/web/src/terminal/ghostty/surface.test.ts) and align the header with " +
  "[SettingsPanels.tsx](apps/web/src/components/settings/SettingsPanels.tsx) before shipping.";

// Skill tokens and Markdown file links become chips, as the composer draws them.
const PROMPT_PREVIEW_PARTS = PROMPT_PREVIEW_TEXT.split(/(\$[\w-]+|\[[^\]]+\]\([^)]+\))/u);

/** The prompt apps/web types into its preview composer, drawn with the same chips. */
export const PromptFontPreview = <M>(h: Html.H<M>, m: Messages) =>
  h.div
    .key("prompt-preview")
    .class("mt-1 mb-2 rounded-lg border border-border bg-background px-3 py-2")
    .children(
      h.p
        .attr("aria-label", m(msg("Prompt font preview")))
        .class(
          "-m-1 block max-h-42 overflow-y-auto p-1 whitespace-pre-wrap wrap-break-word font-[family-name:var(--font-composer,inherit)] text-[length:var(--font-size-prompt,0.875rem)] leading-relaxed text-foreground",
        )
        .children(
          PROMPT_PREVIEW_PARTS.map((part) => {
            if (part.startsWith("$")) return SkillChip(h, part.slice(1));
            const link = /^\[[^\]]+\]\(([^)]+)\)$/u.exec(part);
            return link?.[1] ? FileChip(h, link[1]) : part;
          }),
        ),
    );

const DIFF_PREVIEW_PATCH = [
  "diff --git a/src/formatUser.ts b/src/formatUser.ts",
  "--- a/src/formatUser.ts",
  "+++ b/src/formatUser.ts",
  "@@ -1,3 +1,3 @@",
  " export function formatUser(user: User) {",
  "-  return user.name.toUpperCase();",
  "+  return `${user.name} <${user.email}>`; // 0O 1lI",
  " }",
  "",
].join("\n");

// Unlayered shadow-root rules paint Pierre's surfaces with the app's code tokens, as the diff panel does.
const DIFF_PREVIEW_THEME_BRIDGE = `
  :host {
    color: var(--code-foreground);
    background-color: var(--code-background);
    --diffs-fg: var(--code-foreground);
    --diffs-bg: var(--code-background);
    --diffs-light-bg: var(--code-background);
    --diffs-dark-bg: var(--code-background);
  }
  [data-diffs-header] {
    background-color: var(--code-background);
    color: var(--code-foreground);
  }
`;

/** Renders the sample patch as static highlighted HTML in a shadow root, as apps/web does. */
const DrawDiffPreview = Mount.make(
  "DrawDiffPreview",
  { args: { theme: Schema.Literals(["dark", "light"]) } },
  (node: HTMLDivElement, initial, changes) => {
    let latest = initial;
    return Stream.merge(
      changes.pipe(Stream.tap((args) => Effect.sync(() => (latest = args)))),
      themeSyntaxChanges.pipe(Stream.map(() => latest)),
    ).pipe(
      Stream.mapEffect(({ theme }) =>
        Effect.promise(async () => {
          const diffs = await import("@pierre/diffs");
          const base = theme === "dark" ? "pierre-dark" : "pierre-light";
          return preloadPatchFile({
            patch: DIFF_PREVIEW_PATCH,
            options: {
              diffStyle: "unified",
              theme: resolveSyntaxThemeName(diffs, theme, base),
              preferredHighlighter: "highlights",
            },
          });
        }),
      ),
      Stream.runForEach((results) =>
        Effect.sync(() => {
          const shadow = node.shadowRoot ?? node.attachShadow({ mode: "open" });
          shadow.innerHTML = results.map((result) => result.prerenderedHTML).join("");
          const bridge = document.createElement("style");
          bridge.textContent = DIFF_PREVIEW_THEME_BRIDGE;
          shadow.append(bridge);
        }),
      ),
      Effect.as(Component.noop),
    );
  },
);

// The skeleton is light DOM, so the shadow root hides it once the preview draws.
export const CodeFontPreview = <M>(h: Html.H<M>, theme: "dark" | "light") =>
  h.div
    .key("code-preview")
    .class("mt-1 mb-2 min-h-32")
    .onMount(DrawDiffPreview({ theme }))
    .children(Skeleton(h, { shape: "card" }).class("h-32"));

const TERMINAL_PROMPT =
  "\x1b[1;32m→\x1b[0m \x1b[1;36mt3code\x1b[0m \x1b[1;34mgit:(\x1b[1;31mmain\x1b[1;34m)\x1b[0m \x1b[1;33m✗\x1b[0m ";
const TERMINAL_PREVIEW_TRANSCRIPT =
  `${TERMINAL_PROMPT}vpr dev\r\n` +
  "\r\n" +
  "  \x1b[1;32mVITE\x1b[0m \x1b[32mv7.1.1\x1b[0m  \x1b[2mready in\x1b[0m \x1b[1m1.24s\x1b[0m\r\n" +
  "\r\n" +
  "  \x1b[32m→\x1b[0m  \x1b[2mLocal:\x1b[0m    \x1b[4;36mhttp://127.0.0.1:5173/\x1b[0m\r\n" +
  "  \x1b[32m→\x1b[0m  \x1b[2mNetwork:\x1b[0m  \x1b[4;36mhttp://192.168.1.24:5173/\x1b[0m\r\n" +
  "\r\n" +
  "  \x1b[32m✓ 85 passed\x1b[0m   \x1b[33m△ 2 warnings\x1b[0m   \x1b[31m✗ 0 failed\x1b[0m\r\n" +
  "\r\n" +
  "  \x1b[42;30m READY \x1b[0m \x1b[2mwatching for changes, press\x1b[0m \x1b[1mq\x1b[0m \x1b[2mto quit\x1b[0m\r\n" +
  "\r\n" +
  TERMINAL_PROMPT;
const TERMINAL_PREVIEW_ROWS = TERMINAL_PREVIEW_TRANSCRIPT.split("\r\n").length;

const parseColor = (value: string, fallback: GhosttyColor): GhosttyColor => {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!context) return fallback;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
  return alpha === 0 ? fallback : { r: r ?? fallback.r, g: g ?? fallback.g, b: b ?? fallback.b };
};

const previewTheme = (node: HTMLElement, scheme: "dark" | "light"): GhosttyTheme => {
  const styles = getComputedStyle(node);
  const dark = scheme === "dark";
  return {
    background: parseColor(
      styles.backgroundColor,
      dark ? { r: 14, g: 18, b: 24 } : { r: 255, g: 255, b: 255 },
    ),
    foreground: parseColor(
      styles.color,
      dark ? { r: 237, g: 241, b: 247 } : { r: 28, g: 33, b: 41 },
    ),
    cursor: dark ? { r: 180, g: 203, b: 255 } : { r: 38, g: 56, b: 78 },
    palette: TERMINAL_PALETTES[scheme].map((color) => parseColor(color, { r: 0, g: 0, b: 0 })),
    selectionBackground: dark ? "rgba(180, 203, 255, 0.25)" : "rgba(37, 63, 99, 0.2)",
  };
};

const terminalFont = (family: string, size: number) => {
  const trimmed = family.trim();
  return trimmed.length > 0 ? { family: trimmed, size } : { size };
};

/**
 * Hosts a Ghostty surface that shows the sample transcript and echoes what is typed, and grows
 * the box with the font so every row shows without scrolling.
 */
const DrawTerminalPreview = Mount.make(
  "DrawTerminalPreview",
  {
    args: {
      family: Schema.String,
      size: Schema.Number,
      theme: Schema.Literals(["dark", "light"]),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Effect.scoped(
      Effect.gen(function* () {
        let lineLength = 0;
        const surface: GhosttyTerminalSurface = yield* Effect.acquireRelease(
          Effect.promise(() =>
            GhosttyTerminalSurface.create(node, {
              host: makeTerminalHost(undefined).host,
              theme: previewTheme(node, initial.theme),
              font: terminalFont(initial.family, initial.size),
              onData: (data) => {
                if (data === "\r") {
                  surface.write(`\r\n${TERMINAL_PROMPT}`);
                  lineLength = 0;
                  return;
                }
                if (data === "\x7f" || data === "\b") {
                  if (lineLength > 0) {
                    surface.write("\b \b");
                    lineLength -= 1;
                  }
                  return;
                }
                if (data.startsWith("\x1b")) return;
                const printable = [...data]
                  .filter((character) => character >= " " && character !== "\x7f")
                  .join("");
                if (printable.length === 0) return;
                surface.write(printable);
                lineLength += printable.length;
              },
              onBinary: () => {},
              onReply: () => {},
              onResize: () => {},
              onSelectionChange: () => {},
              beforeKey: (event) => event.key !== "Tab",
              onLinkActivate: () => {},
            }),
          ),
          (created) => Effect.sync(() => created.dispose()),
        );
        surface.write(TERMINAL_PREVIEW_TRANSCRIPT);
        let scheme = initial.theme;
        // The colors come from computed styles, which a palette or theme change rewrites on the
        // root element without changing the light or dark scheme. Scroll locks and the like change
        // the root's class and style too, leaving the colors alone, so compare before re-theming.
        const colorsOf = () => {
          const styles = getComputedStyle(node);
          return `${scheme}\u0000${styles.backgroundColor}\u0000${styles.color}`;
        };
        let colors = colorsOf();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const observer = new MutationObserver(() => {
              const next = colorsOf();
              if (next === colors) return;
              colors = next;
              surface.setTheme(previewTheme(node, scheme));
            });
            observer.observe(document.documentElement, { attributeFilter: ["class", "style"] });
            return observer;
          }),
          (observer) => Effect.sync(() => observer.disconnect()),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.gen(function* () {
            if (next.theme !== scheme) {
              scheme = next.theme;
              colors = colorsOf();
              surface.setTheme(previewTheme(node, scheme));
            }
            yield* Effect.promise(() => surface.setFont(terminalFont(next.family, next.size)));
            // The border sits inside the box's height and is not part of the terminal's grid.
            const border = node.offsetHeight - node.clientHeight;
            node.style.height = `${surface.heightForRows(TERMINAL_PREVIEW_ROWS) + border}px`;
            surface.fit();
          }),
        );
        return Component.noop;
      }),
    ),
);

export const TerminalFontPreview = <M>(
  h: Html.H<M>,
  m: Messages,
  options: { readonly family: string; readonly size: number; readonly theme: "dark" | "light" },
) =>
  h.div
    .key("terminal-preview")
    .attr("aria-label", m(msg("Terminal font preview")))
    .class("relative mt-1 mb-2 h-52 overflow-hidden rounded-lg border border-border")
    .onMount(DrawTerminalPreview(options));
