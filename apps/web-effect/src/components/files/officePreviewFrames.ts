import * as Mount from "effect/ui/Mount";
import DOMPurify from "dompurify";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { focusFullscreenVideo } from "@t3tools/shared/videoFullscreenFocus";

// apps/web's sandboxed document and EPUB frames (DocumentPages, epubSource, EpubViewer's
// ReadingFrame). Scripts never run in either frame; each carries its own CSP.

const DOCUMENT_TAGS = [
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "div",
  "span",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "caption",
  "figure",
  "figcaption",
  "br",
  "hr",
  "sub",
  "sup",
  "dl",
  "dt",
  "dd",
  "img",
  "ruby",
  "rt",
  "rp",
];

export const DOCUMENT_ATTRIBUTES = [
  "src",
  "alt",
  "style",
  "colspan",
  "rowspan",
  "start",
  "reversed",
  "value",
  "hidden",
  "data-odf-whitespace",
  "data-odf-normal-weight",
  "data-odf-normal-style",
  "data-odf-caps",
  "data-odf-small-caps",
  "data-odf-unmarked",
  "data-odf-bullet",
  "data-odf-prefix",
  "data-odf-suffix",
  "data-odf-format",
  "data-rtf-whitespace",
  "data-rtf-caps",
  "data-rtf-small-caps",
  "data-rtf-symbol",
];

export const DOCUMENT_IMAGE_SOURCE =
  /^data:image\/(png|jpe?g|gif|webp);base64,[a-z\d+/\t\n\f\r ]*(?:=[\t\n\f\r ]*){0,2}$/i;

export function sanitizeDocumentHtml(source: string): string {
  const fragment = DOMPurify.sanitize(source, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: DOCUMENT_TAGS,
    ADD_ATTR: (attribute, tag) => attribute === "type" && tag === "ol",
    ALLOWED_ATTR: [...DOCUMENT_ATTRIBUTES],
  });
  for (const image of fragment.querySelectorAll("img")) {
    if (!DOCUMENT_IMAGE_SOURCE.test(image.getAttribute("src") ?? "")) image.remove();
  }
  // Authored styles are dropped, but what they hide stays hidden, such as xarray's styled view.
  for (const element of fragment.querySelectorAll<HTMLElement>("[style]")) {
    if (element.style.display === "none") element.hidden = true;
    element.removeAttribute("style");
  }
  const container = document.createElement("div");
  container.append(fragment);
  return container.innerHTML;
}

// The frame cannot inherit the host palette across its sandbox boundary.
const documentColors = () => {
  const style = getComputedStyle(document.documentElement);
  return ["background", "foreground", "card", "border"].map((token) =>
    style.getPropertyValue(`--${token}`),
  );
};

/** apps/web's DocumentPages stylesheet; a notebook `output` sits flush and sizes to its content. */
// Task-list checkboxes are list-style-type strings: Safari before 27.3 ignores `content` on ::marker.
// Chromium's counter() ignores an item's own number, so `[value]` sets the counter from it.
// Word's letters go aa, bb, cc after z; the browser's own go aa, ab, ac.
export const documentStyle = (
  colors: ReadonlyArray<string>,
  theme: "dark" | "light",
  zoom: number,
  output: boolean,
) =>
  `:root{color-scheme:${theme}}html{background:${colors[0]};color:${colors[1]};font:${15 * zoom}px/1.65 system-ui,sans-serif}body{box-sizing:border-box;margin:${output ? "0" : "20px auto"};padding:${output ? "16px" : "32px"};width:${output ? "100%" : "calc(100% - 40px)"};max-width:${860 * zoom}px;min-height:${output ? "0" : "calc(100vh - 40px)"};display:flow-root;background:${colors[2]};overflow-wrap:anywhere}h1,h2,h3{line-height:1.25}img{max-width:100%;height:auto}table{border-collapse:collapse;min-width:100%;max-width:100%}td,th{border:1px solid ${colors[3]};padding:6px 12px;text-align:left}th{background:${colors[0]}}tr:nth-child(even){background:${colors[0]}}pre,span[data-odf-whitespace],p[data-rtf-whitespace]{white-space:pre-wrap}[data-rtf-caps],[data-odf-caps]{text-transform:uppercase}[data-rtf-small-caps],[data-odf-small-caps]{font-variant-caps:small-caps}[data-rtf-symbol]{text-transform:none;font-variant-caps:normal}[data-odf-normal-weight]{font-weight:400}[data-odf-normal-style]{font-style:normal}ul[data-odf-unmarked]>li{list-style:none}li[data-odf-bullet="☐"]{list-style-type:"☐ "}li[data-odf-bullet="☑"]{list-style-type:"☑ "}li[data-odf-bullet="☒"]{list-style-type:"☒ "}li[data-odf-suffix]::marker{content:attr(data-odf-prefix) counter(list-item,var(--odf-counter,decimal)) attr(data-odf-suffix) " "}li[data-odf-suffix][value]{counter-set:list-item attr(value type(<integer>))}li[data-odf-format]{--odf-counter:decimal}li[data-odf-format=a]{--odf-counter:lower-alpha}li[data-odf-format=A]{--odf-counter:upper-alpha}li[data-odf-format=i]{--odf-counter:lower-roman}li[data-odf-format=I]{--odf-counter:upper-roman}@counter-style odf-doubled-lower-alpha{system:symbolic;symbols:a b c d e f g h i j k l m n o p q r s t u v w x y z}@counter-style odf-doubled-upper-alpha{system:symbolic;symbols:A B C D E F G H I J K L M N O P Q R S T U V W X Y Z}ol[data-odf-format=aa]>li{--odf-counter:odf-doubled-lower-alpha;list-style-type:odf-doubled-lower-alpha}ol[data-odf-format=AA]>li{--odf-counter:odf-doubled-upper-alpha;list-style-type:odf-doubled-upper-alpha}*{scrollbar-width:thin}${output ? "" : "@media(max-width:420px){body{padding:20px;width:calc(100% - 24px);margin:12px auto}}"}`;

const documentSource = (html: string, theme: "dark" | "light", zoom: number, output = false) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>${documentStyle(documentColors(), theme, zoom, output)}</style></head><body>${sanitizeDocumentHtml(html)}</body></html>`;

/** apps/web's DocumentPages frame: a sanitized page in a fully sandboxed iframe. */
export const MountDocumentFrame = Mount.make(
  "OfficeDocumentFrame",
  {
    args: {
      html: Schema.String,
      title: Schema.String,
      theme: Schema.Literals(["dark", "light"]),
      zoom: Schema.Number,
    },
  },
  (node: HTMLIFrameElement, initial, changes) =>
    Effect.sync(() => {
      node.setAttribute("sandbox", "");
      node.title = initial.title;
      node.srcdoc = documentSource(initial.html, initial.theme, initial.zoom);
    }).pipe(
      Effect.andThen(
        Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            node.title = args.title;
            node.srcdoc = documentSource(args.html, args.theme, args.zoom);
          }),
        ),
      ),
      Effect.andThen(Effect.never),
    ),
);

/** A classic horizontal scrollbar belongs to the frame's viewport, outside the body. */
export const notebookOutputHeight = (
  bodyHeight: number,
  viewportHeight: number,
  rootClientHeight: number,
) => Math.ceil(bodyHeight) + Math.max(0, viewportHeight - rootClientHeight);

/**
 * apps/web's DocumentPages `output` frame: a notebook cell's saved HTML output. Same-origin access
 * lets the app measure it to its content's height; scripts stay blocked.
 */
export const MountNotebookOutputFrame = Mount.make(
  "NotebookOutputFrame",
  {
    args: { html: Schema.String, title: Schema.String, theme: Schema.Literals(["dark", "light"]) },
  },
  (node: HTMLIFrameElement, initial, changes) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const observer = new ResizeObserver(() => measure());
        const measure = () => {
          const doc = node.contentDocument;
          const view = doc?.defaultView;
          if (!doc?.body || !view) return;
          const height = notebookOutputHeight(
            doc.body.getBoundingClientRect().height,
            view.innerHeight,
            doc.documentElement.clientHeight,
          );
          if (height > 0) node.style.height = `${height}px`;
        };
        const loaded = () => {
          observer.disconnect();
          const doc = node.contentDocument;
          if (!doc?.body) return;
          observer.observe(doc.body);
          observer.observe(doc.documentElement);
          measure();
        };
        node.setAttribute("sandbox", "allow-same-origin");
        node.title = initial.title;
        node.addEventListener("load", loaded);
        node.srcdoc = documentSource(initial.html, initial.theme, 1, true);
        return () => {
          node.removeEventListener("load", loaded);
          observer.disconnect();
        };
      }),
      (stop) => Effect.sync(stop),
    ).pipe(
      // The frame stays while its cell shows: a new theme or output reloads it, as apps/web's srcDoc.
      Effect.andThen(
        Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            node.title = args.title;
            const source = documentSource(args.html, args.theme, 1, true);
            if (node.srcdoc !== source) node.srcdoc = source;
          }),
        ),
      ),
      Effect.andThen(Effect.never),
    ),
);

export const EpubStyle = Schema.Struct({ css: Schema.String, media: Schema.String });

/** A media-overlay clip: the audio that reads one element of the chapter aloud. */
export const EpubNarrationCue = Schema.Struct({
  src: Schema.String,
  begin: Schema.Number,
  end: Schema.NullOr(Schema.Number),
  anchor: Schema.NullOr(Schema.String),
});
export type EpubNarrationCue = typeof EpubNarrationCue.Type;

export const EpubPage = Schema.Struct({
  html: Schema.String,
  title: Schema.NullOr(Schema.String),
  styles: Schema.Array(EpubStyle),
  htmlAttrs: Schema.String,
  bodyAttrs: Schema.String,
  fixed: Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
  imagePage: Schema.Boolean,
  narration: Schema.Array(EpubNarrationCue),
});
export type EpubPage = typeof EpubPage.Type;

export const EpubLocation = Schema.Struct({
  index: Schema.Number,
  anchor: Schema.NullOr(Schema.String),
});
export type EpubLocation = typeof EpubLocation.Type;

const mathNamespace = "http://www.w3.org/1998/Math/MathML";

function epubSource(page: EpubPage, dark: boolean) {
  const styles = page.styles
    .map(
      ({ css, media }) =>
        `<style media="${media.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")}">${css}</style>`,
    )
    .join("");
  const layout = page.imagePage
    ? page.fixed
      ? "html,body{width:100%;height:100%;margin:0}body>img,body>svg{display:block}"
      : "body{margin:0;display:grid;place-items:center;min-height:100vh}img,svg{max-width:100vw;max-height:100vh;height:auto;object-fit:contain}"
    : "";
  const media = page.fixed
    ? ""
    : "@media(max-width:600px){audio,video{max-width:100%}video{height:auto}}";
  const narration = page.narration.length
    ? ".t3-epub-narration-active{outline:2px solid #3195ac!important;outline-offset:2px}"
    : "";
  return `<!doctype html><html${page.htmlAttrs}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob:; font-src data:; media-src blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>@layer preview{*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}${media}}:root{color-scheme:${dark ? "dark" : "light"}}${layout}${narration}</style>${styles}</head><body${page.bodyAttrs}>${page.html}</body></html>`;
}

function prepareEpubDocument(doc: Document) {
  // XHTML can contain nested links, which the HTML parser would split and truncate.
  for (const placeholder of doc.querySelectorAll("epub-nested-link")) {
    const link = doc.createElement("a");
    for (const { name, value } of placeholder.attributes) link.setAttribute(name, value);
    while (placeholder.firstChild) link.append(placeholder.firstChild);
    placeholder.replaceWith(link);
  }
  // HTML inserts tbody around direct rows. XHTML styles can target those rows as table children.
  for (const body of doc.querySelectorAll(
    "table[data-epub-direct-rows] > tbody:not([data-epub-authored])",
  )) {
    const rows = doc.createDocumentFragment();
    while (body.firstChild) rows.append(body.firstChild);
    body.replaceWith(rows);
  }
  const expressions = doc.getElementsByTagNameNS(mathNamespace, "mfenced");
  const fences = Array.from(expressions).flatMap((expression) => expandMathFences(doc, expression));
  // WebKit can drop a stretchy fence if the available math font lacks a glyph for it.
  const missing = fences.filter((fence) => fence.getBoundingClientRect().width === 0);
  for (const fence of missing) fence.setAttribute("stretchy", "false");
}

function expandMathFences(doc: Document, expression: Element) {
  const row = doc.createElementNS(mathNamespace, "mrow");
  for (const { name, value } of expression.attributes) row.setAttribute(name, value);
  const appendOperator = (
    target: Element,
    text: string,
    kind: "fence" | "separator",
    form: string,
  ) => {
    if (!text) return;
    const operator = doc.createElementNS(mathNamespace, "mo");
    operator.setAttribute(kind, "true");
    operator.setAttribute("form", form);
    operator.textContent = text;
    target.append(operator);
    return operator;
  };
  const open = (expression.getAttribute("open") ?? "(").replace(/[\t\n\r ]+/g, " ").trim();
  const close = (expression.getAttribute("close") ?? ")").replace(/[\t\n\r ]+/g, " ").trim();
  const separators = [...(expression.getAttribute("separators") ?? ",").replace(/[\t\n\r ]/g, "")];
  const opening = appendOperator(row, open, "fence", "prefix");
  const args = Array.from(expression.children);
  const contents = args.length > 1 ? doc.createElementNS(mathNamespace, "mrow") : row;
  for (const [index, child] of args.entries()) {
    const separator = separators[Math.min(index - 1, separators.length - 1)];
    if (separator) appendOperator(contents, separator, "separator", "infix");
    contents.append(child);
  }
  if (contents !== row) row.append(contents);
  const closing = appendOperator(row, close, "fence", "postfix");
  expression.replaceWith(row);
  return [opening, closing].filter((operator) => operator !== undefined);
}

const EXTERNAL_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/** apps/web's `externalUrl`: only links the host may open outside the app. */
const externalUrl = (href: string) => {
  try {
    const url = new URL(href);
    return EXTERNAL_SCHEMES.has(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
};

function goToAnchor(doc: Document, anchor: string | null, container: HTMLElement) {
  const target = anchor && (doc.getElementById(anchor) ?? doc.getElementsByName(anchor)[0]);
  if (target) target.scrollIntoView();
  else if (!anchor || anchor.toLowerCase() === "top") {
    doc.defaultView?.scrollTo(0, 0);
    // A zoomed fixed-layout page scrolls in its container, not in its own window.
    container.scrollTo(0, 0);
  }
}

export type NarrationState = { readonly playing: boolean; readonly failed: boolean };

/**
 * apps/web's EpubNarration: plays the chapter's media-overlay clips in order and outlines the
 * element each one reads. Its own audio element, so nothing in the sandboxed frame runs.
 */
function createNarration(
  cues: ReadonlyArray<EpubNarrationCue>,
  frame: HTMLIFrameElement,
  onState: (state: NarrationState) => void,
) {
  const player = document.createElement("audio");
  player.preload = "none";
  let active = false;
  let failed = false;
  let index = 0;
  let request = 0;
  let highlight: Element | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const report = () => onState({ playing: active, failed });
  const mark = (cue: EpubNarrationCue | undefined) => {
    const doc = frame.contentDocument;
    const target = cue?.anchor ? (doc?.getElementById(cue.anchor) ?? null) : null;
    if (target === highlight) return;
    highlight?.classList.remove("t3-epub-narration-active");
    highlight = target;
    const view = doc?.defaultView;
    if (!target || !view) return;
    target.classList.add("t3-epub-narration-active");
    const rect = target.getBoundingClientRect();
    // A paginated chapter lays its text out in columns, so the cue can be off to either side.
    if (
      rect.top < 0 ||
      rect.bottom > view.innerHeight ||
      rect.left < 0 ||
      rect.right > view.innerWidth
    )
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  const pause = () => {
    active = false;
    request++;
    player.pause();
    report();
  };
  const finish = () => {
    pause();
    index = 0;
    player.removeAttribute("src");
    mark(undefined);
  };
  const fail = () => {
    failed = true;
    finish();
  };
  const play = (cue: EpubNarrationCue, resume: boolean) => {
    const command = ++request;
    const sameSource = player.getAttribute("src") === cue.src;
    const reload = sameSource && player.error !== null;
    const start = resume && sameSource ? player.currentTime : cue.begin;
    if (!sameSource) player.src = cue.src;
    else if (reload) player.load();
    if (!resume || !sameSource || reload) player.currentTime = start;
    void player.play().catch(() => {
      if (command === request) fail();
    });
  };
  const advance = () => {
    const previous = cues[index];
    const next = cues[++index];
    if (!next) return finish();
    // Consecutive clips of one file play straight through rather than seeking between them.
    if (
      player.ended ||
      previous?.src !== next.src ||
      previous.end === null ||
      Math.abs(next.begin - previous.end) > 0.02
    )
      play(next, false);
  };
  const synchronize = () => {
    const cue = cues[index];
    if (!active || !cue) return;
    if (!player.seeking && cue.end !== null && player.currentTime >= cue.end) advance();
    if (active) mark(cues[index]);
  };
  const stopTimer = () => clearInterval(timer);
  // timeupdate fires only a few times a second, too slow for short clips.
  const startTimer = () => {
    stopTimer();
    synchronize();
    timer = setInterval(synchronize, 50);
  };
  const onError = () => {
    if (active && player.error) fail();
  };
  const ended = () => {
    if (active && player.ended) advance();
  };
  player.addEventListener("playing", startTimer);
  player.addEventListener("pause", stopTimer);
  player.addEventListener("timeupdate", synchronize);
  player.addEventListener("error", onError);
  player.addEventListener("ended", ended);
  return {
    toggle: () => {
      if (active) return pause();
      const cue = cues[index];
      if (!cue) return;
      failed = false;
      active = true;
      report();
      play(cue, true);
    },
    close: () => {
      active = false;
      request++;
      stopTimer();
      player.removeEventListener("playing", startTimer);
      player.removeEventListener("pause", stopTimer);
      player.removeEventListener("timeupdate", synchronize);
      player.removeEventListener("error", onError);
      player.removeEventListener("ended", ended);
      player.pause();
      player.removeAttribute("src");
      highlight?.classList.remove("t3-epub-narration-active");
    },
  };
}

export type EpubFrameEvent =
  | { readonly _tag: "Navigated"; readonly location: EpubLocation }
  | { readonly _tag: "Narration"; readonly state: NarrationState };

/**
 * apps/web's EPUB ReadingFrame: the chapter in a script-free same-origin frame, scaled to fit
 * for fixed layouts. Emits the locations its internal links lead to, and narrates the chapter
 * each time `narrate` changes.
 */
export const MountEpubFrame = Mount.makeStream(
  "EpubFrame",
  {
    args: {
      page: EpubPage,
      title: Schema.String,
      location: EpubLocation,
      zoom: Schema.Number,
      dark: Schema.Boolean,
      narrate: Schema.Number,
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.callback<EpubFrameEvent>((queue) =>
      Effect.gen(function* () {
        const fixed = initial.page.fixed;
        let current = initial;
        const box = document.createElement("div");
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-same-origin");
        frame.className = `block border-0 ${fixed ? "origin-top-left" : "size-full"}`;
        box.className = fixed ? "mx-auto" : "size-full";
        box.append(frame);
        node.append(box);
        const darkPage = (args: typeof initial) =>
          args.dark && args.page.styles.length === 0 && !fixed;
        const layout = () => {
          frame.title = current.title;
          frame.style.background = darkPage(current) ? "" : "#fff";
          if (fixed) {
            const scale =
              Math.min(node.clientWidth / fixed.width, node.clientHeight / fixed.height) *
              current.zoom;
            Object.assign(box.style, {
              width: `${fixed.width * scale}px`,
              height: `${fixed.height * scale}px`,
              overflow: "hidden",
            });
            Object.assign(frame.style, {
              width: `${fixed.width}px`,
              height: `${fixed.height}px`,
              transform: `scale(${scale})`,
            });
          } else {
            frame.contentDocument?.documentElement?.style.setProperty(
              "zoom",
              String(current.zoom),
              "important",
            );
          }
        };
        frame.addEventListener("load", () => {
          const doc = frame.contentDocument;
          if (!doc?.body) return;
          prepareEpubDocument(doc);
          for (const video of doc.querySelectorAll("video")) {
            video.addEventListener("fullscreenchange", () => focusFullscreenVideo(video));
          }
          layout();
          goToAnchor(doc, current.location.anchor, node);
          doc.addEventListener("click", (click) => {
            const view = doc.defaultView;
            const target = click.target;
            if (view === null || !(target instanceof view.Element)) return;
            const link = target.closest("a[href]");
            if (!link) return;
            click.preventDefault();
            const href = link.getAttribute("data-epub-external");
            if (href !== null) {
              const url = externalUrl(href);
              if (url && click.isTrusted) window.open(url, "_blank", "noopener,noreferrer");
              return;
            }
            const linkIndex = link.getAttribute("data-epub-index");
            if (linkIndex === null) return;
            const index = Number(linkIndex);
            const anchor = link.getAttribute("data-epub-anchor");
            if (index === current.location.index) goToAnchor(doc, anchor, node);
            Queue.offerUnsafe(queue, { _tag: "Navigated", location: { index, anchor } });
          });
        });
        frame.srcdoc = epubSource(initial.page, darkPage(initial));
        const observer = new ResizeObserver(layout);
        observer.observe(node);
        const narration =
          initial.page.narration.length > 0
            ? createNarration(initial.page.narration, frame, (state) =>
                Queue.offerUnsafe(queue, { _tag: "Narration", state }),
              )
            : null;
        let narrateId = initial.narrate;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            narration?.close();
            observer.disconnect();
            box.remove();
          }),
        );
        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            const previous = current;
            current = args;
            if (args.narrate !== narrateId) {
              narrateId = args.narrate;
              narration?.toggle();
            }
            if (darkPage(previous) !== darkPage(args) || previous.page.html !== args.page.html) {
              frame.srcdoc = epubSource(args.page, darkPage(args));
              return;
            }
            layout();
            const doc = frame.contentDocument;
            if (doc?.body && previous.location.anchor !== args.location.anchor) {
              goToAnchor(doc, args.location.anchor, node);
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
