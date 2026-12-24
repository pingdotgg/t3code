import type * as Html from "effect/ui/html/Html";
import type { EditorId } from "@t3tools/contracts/editor";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { FolderClosed } from "lucide";

import { LucideIcon } from "../ui/Lucide.ts";

// apps/web's editorIconOptions: each editor's logo, drawn from static markup. Colour logos are
// <img>s (their gradient and mask ids stay inside the image); one-colour logos are masks so they
// take the text colour, as apps/web's `currentColor` fills do.

// Generated from apps/web's components/Icons.tsx and JetBrainsIcons.tsx (renderToStaticMarkup).
// Files, not inline markup: the details card is in the boot chunk, and only the installed editors
// show, so each logo loads the first time it draws (about 26 KB gzip kept out of the boot chunk).
const files = import.meta.glob<string>("./editorIcons/*", {
  query: "?no-inline",
  import: "default",
  eager: true,
});
const fileOf = (name: string) => files[`./editorIcons/${name}`];
const maskOf = (key: string) => {
  const url = fileOf(`mask-${key}.svg`);
  return url === undefined ? undefined : `url("${url}")`;
};
const imageOf = (key: string) => fileOf(key === "antigravity" ? "antigravity.png" : `${key}.svg`);

/** apps/web getOpenInIconClass: brand logos at full strength, the generic folder muted. */
const BRAND = "text-foreground opacity-100";
const GENERIC = "text-muted-foreground";
// apps/web's CursorIcon fills, per theme.
const CURSOR = "bg-[#26251E] opacity-100 dark:bg-[#EDECEC]";

/** apps/web's menu-item svg size, for a logo leading a menu row. */
export const MENU_EDITOR_ICON = "-mx-0.5 size-4.5 sm:size-4";

const platform = () => (typeof navigator === "undefined" ? "" : navigator.platform);

const iconKey = (editor: EditorId): string => {
  if (editor !== "file-manager") return editor;
  const current = platform();
  if (isMacPlatform(current)) return "finder";
  if (/^win(dows)?/i.test(current)) return "explorer";
  return "folder";
};

const maskStyle = (url: string) =>
  `mask-image:${url};-webkit-mask-image:${url};mask-size:contain;-webkit-mask-size:contain;mask-repeat:no-repeat;-webkit-mask-repeat:no-repeat;mask-position:center;-webkit-mask-position:center`;

/**
 * `editor`'s logo, decorative, sized by `sizeClass` (apps/web's `size-4` / `size-3.5`), or null
 * when the editor has none.
 */
export const EditorIcon = <M>(h: Html.H<M>, editor: EditorId, sizeClass: string) => {
  const key = iconKey(editor);
  if (key === "folder") {
    return LucideIcon(h, FolderClosed).attr(
      "class",
      `pointer-events-none shrink-0 ${sizeClass} ${GENERIC}`,
    );
  }
  const src = imageOf(key);
  if (src !== undefined) {
    return h.img
      .attr("src", src)
      .attr("alt", "")
      .attr("aria-hidden", "true")
      .attr("draggable", "false")
      .class("pointer-events-none shrink-0", sizeClass, BRAND);
  }
  const mask = maskOf(key);
  if (mask === undefined) return null;
  return h.span
    .attr("aria-hidden", "true")
    .attr("style", maskStyle(mask))
    .class(
      "pointer-events-none inline-block shrink-0",
      sizeClass,
      key === "cursor" ? CURSOR : `bg-current ${BRAND}`,
    );
};
